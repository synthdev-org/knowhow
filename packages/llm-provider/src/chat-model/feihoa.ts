// RawChatModel adapter — indexing-scoped queued-inference provider
// (docs/plans/plan-feihoa-indexing-provider.md Phase 3; ADR 0008). Feihoa's
// inference is queued: a `429`/`503` response means "retry after the given
// delay, still processing", not a hard failure. No business logic here
// (architecture rule 3 — adapters implement the domain-owned `RawChatModel`
// port; naming convention: `domain` defines `RawChatModel`, this adapter
// provides `FeihoaChatModel`).
//
// Two independent timeouts, deliberately not conflated (see
// docs/plans/plan-feihoa-indexing-provider.md "Assumptions this plan
// makes"):
//   - `requestTimeoutMs` (`FEIHOA_REQUEST_TIMEOUT_MS`) bounds ONE HTTP
//     attempt (a hung `fetch`), mirroring `LmStudioChatModel`'s timeout
//     pattern exactly.
//   - `maxQueueWaitMs` (`FEIHOA_MAX_QUEUE_WAIT_MS`) bounds the TOTAL time
//     this call is willing to spend waiting out `429`/`503` `Retry-After`
//     backoffs across every retry, enforced by clamping each individual
//     sleep to the remaining budget — never checked only after a
//     potentially-huge sleep already completed (see "Security review" in
//     the plan: an oversized/malicious `Retry-After` must never produce an
//     unbounded wait).

import { randomUUID } from "node:crypto";

import type { Counter, Meter } from "@opentelemetry/api";

import type { RawChatModel, RawCompletion } from "../domain/raw-chat-model.js";
// Reused, not redeclared (Phase 3 instruction) — `FetchLike` is a
// transport-shape type, not lm-studio-specific; only one copy should exist
// in this module so the barrel never re-exports it twice.
import type { FetchLike } from "./lm-studio.js";

export interface FeihoaConfig {
  /** `FEIHOA_API_KEY` — sent as `Authorization: Bearer <apiKey>`. Never
   * logged (see the plan's "Security review"). */
  apiKey: string;
  /** `FEIHOA_BASE_URL` — the OpenAI-compatible base endpoint. Also
   * surfaced verbatim as `.host`. */
  baseUrl: string;
  /** `FEIHOA_MODEL`. */
  model: string;
  /** `FEIHOA_MAX_QUEUE_WAIT_MS` — total budget this call will spend
   * sleeping out `429`/`503` `Retry-After` backoffs, across every retry.
   * Defaults to `DEFAULT_FEIHOA_MAX_QUEUE_WAIT_MS`. */
  maxQueueWaitMs?: number;
  /** `FEIHOA_REQUEST_TIMEOUT_MS` — client-side timeout for ONE HTTP
   * attempt, aborted via `AbortController`. Defaults to
   * `DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS`. */
  requestTimeoutMs?: number;
}

/** Deliberately short (see the plan's "Assumptions") — `sync-container.ts`
 * processes documents sequentially, so this ceiling is paid once per slow
 * document in a sync batch, not once per sync tick. Overridable via
 * `FEIHOA_MAX_QUEUE_WAIT_MS` without a code change. */
export const DEFAULT_FEIHOA_MAX_QUEUE_WAIT_MS = 180_000;

/** Bounds a single hung `fetch`, distinct from the queue-wait ceiling
 * above. Overridable via `FEIHOA_REQUEST_TIMEOUT_MS`. */
export const DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS = 30_000;

/** Used when a `429`/`503` response is missing a `Retry-After` header or it
 * doesn't parse — the docs don't say what to do here, and failing the whole
 * call on a missing header would be more surprising than a short default
 * wait (see the plan's "Assumptions"). */
const DEFAULT_RETRY_AFTER_MS = 5_000;

/** The two statuses `Retry-After` applies to and that Feihoa's "unavailable
 * request" retry wording matches (see the plan's "Assumptions" — the docs
 * name `Retry-After` conceptually but never enumerate which statuses carry
 * it). */
const RETRYABLE_STATUSES = new Set([429, 503]);

/** Typed timeout error for a single hung HTTP attempt (readonly `timeoutMs`
 * field, mirroring `LmStudioTimeoutError`) — lets a caller `instanceof`-
 * discriminate a client-side per-attempt timeout from the distinct
 * queue-wait-ceiling timeout below. */
export class FeihoaRequestTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Feihoa request timed out after ${timeoutMs}ms (see FEIHOA_REQUEST_TIMEOUT_MS)`);
    this.name = "FeihoaRequestTimeoutError";
  }
}

/** Thrown when the accumulated `429`/`503` `Retry-After` waits for one
 * logical call exhaust `maxQueueWaitMs` without a successful response.
 * **The `.message` must keep containing the literal substring `"timeout"`
 * or `"timed out"`** — `InstrumentedChatModel`'s `classifyProviderError`
 * checks for that substring BEFORE its `'rate limit'`/`'429'`/`'throttl'`
 * check, which is what buckets this as `errorType: 'timeout'` rather than
 * `'rate_limited'` (see the plan's "Assumptions" and
 * `instrumented.test.ts`'s classification test — this is load-bearing
 * wording, not decorative). */
export class FeihoaQueueTimeoutError extends Error {
  constructor(readonly maxQueueWaitMs: number) {
    super(`Feihoa queue wait exceeded FEIHOA_MAX_QUEUE_WAIT_MS (timed out after ${maxQueueWaitMs}ms)`);
    this.name = "FeihoaQueueTimeoutError";
  }
}

interface FeihoaChatCompletionResponse {
  choices: Array<{ message: { content: string | null } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

/** Same defensive guard-shaped check as `lm-studio.ts`'s
 * `isChatCompletionResponse` (not imported/shared — it's a three-line
 * structural check on a locally-declared type, not a component worth a
 * cross-adapter dependency). `response.ok` alone can't catch a 200 that
 * answers with an error-shaped or empty body. */
function isChatCompletionResponse(body: unknown): body is FeihoaChatCompletionResponse {
  return (
    typeof body === "object" &&
    body !== null &&
    Array.isArray((body as { choices?: unknown }).choices) &&
    // A `choices: []` response is treated as malformed, not a valid
    // zero-completion success — an empty array would otherwise vacuously
    // pass `.every()` below and silently degrade to `text: ""` in
    // parseResponse rather than surfacing as a provider failure.
    (body as FeihoaChatCompletionResponse).choices.length > 0 &&
    (body as FeihoaChatCompletionResponse).choices.every(
      (choice) =>
        typeof choice === "object" &&
        choice !== null &&
        typeof choice.message === "object" &&
        choice.message !== null &&
        // `content` must be a string or null/undefined — never any other
        // type. Without this, a non-string `content` (e.g. a number) would
        // survive the `?? ""` fallback in parseResponse() untouched, since
        // it isn't nullish, leaking a non-string value into RawCompletion's
        // `text: string` contract.
        (choice.message.content === null ||
          choice.message.content === undefined ||
          typeof choice.message.content === "string"),
    )
  );
}

/** Numeric-seconds-or-HTTP-date `Retry-After` parser. The numeric-seconds
 * idiom (`Number.parseInt` + `Number.isFinite` fallback) is the same
 * one-liner already used by
 * `packages/connectors/confluence/src/domain/classify-error.ts` and its
 * Slack/wiki siblings — copied as an idiom, not extracted into a shared
 * helper module (see Phase 3's "Not extracted from/into a shared helper"
 * note: this parser also clamps against an overall budget and drives an
 * inline retry loop, a structurally different shape from those three
 * header-only parsers and from `connectors/runtime`'s externally-scheduled
 * backoff dispatcher). The HTTP-date form uses the built-in `Date` parser
 * rather than hand-rolling RFC 7231 date parsing.
 */
function parseRetryAfterMs(header: string | null): number {
  if (header === null) return DEFAULT_RETRY_AFTER_MS;

  const seconds = Number.parseInt(header, 10);
  // A negative OR zero value (malicious or buggy upstream) must never
  // produce a non-positive wait — a `0` here would leave `elapsedWaitMs` in
  // generateRaw() unchanged each retry (clampedWaitMs = min(0, remaining) =
  // 0), so it would never accumulate up to maxQueueWaitMs and could retry
  // forever, defeating the ceiling entirely instead of respecting the
  // security-critical clamp documented on that loop. Treated the same as a
  // missing/malformed header: falls through to the default wait below.
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;

  const dateMs = new Date(header).getTime();
  if (Number.isFinite(dateMs)) {
    const deltaMs = dateMs - Date.now();
    return deltaMs > 0 ? deltaMs : DEFAULT_RETRY_AFTER_MS;
  }

  return DEFAULT_RETRY_AFTER_MS;
}

export class FeihoaChatModel implements RawChatModel {
  readonly provider = "feihoa" as const;
  readonly model: string;
  readonly host: string;

  // Optional — created once, in the constructor, only when `meter` is
  // supplied (same "cheap, dedupe-safe, never per-call" posture
  // `InstrumentedChatModel` uses for its own histograms). `undefined` in
  // every unit test that doesn't pass a `meter`, so `.add()` calls below are
  // always guarded with `?.`.
  private readonly retryCounter: Counter | undefined;

  constructor(
    private readonly config: FeihoaConfig,
    private readonly fetchFn: FetchLike = fetch,
    // Injectable so unit tests never do a real sleep (rule-testing rule 6).
    // Defaults to a real timer-backed sleep, same posture as
    // `LmStudioChatModel`'s `fetchFn` default.
    private readonly sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    meter?: Meter,
  ) {
    this.model = config.model;
    this.host = config.baseUrl;
    this.retryCounter = meter?.createCounter("knowhow.llm_provider.feihoa.retry_total", {
      description: "Retryable (429/503) Feihoa responses retried after a Retry-After wait.",
      unit: "{retry}",
    });
  }

  async generateRaw(prompt: string, opts?: { maxTokens?: number }): Promise<RawCompletion> {
    const requestTimeoutMs = this.config.requestTimeoutMs ?? DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS;
    const maxQueueWaitMs = this.config.maxQueueWaitMs ?? DEFAULT_FEIHOA_MAX_QUEUE_WAIT_MS;

    // One key for the whole logical call, sent on EVERY attempt (including
    // retries after a 429/503) — required by Feihoa's docs so the queue
    // never processes (or bills) the same logical request twice. This is a
    // correctness requirement, not a style choice (see the plan's
    // "Security review").
    const idempotencyKey = randomUUID();

    // Serialized ONCE per logical call, not per attempt — `prompt`/`opts`
    // never change across retries of the same call, so re-running
    // `JSON.stringify` on every 429/503 retry would be wasted work on the
    // hot path of every enrichment call that queues.
    const body = JSON.stringify({
      model: this.model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: opts?.maxTokens,
    });

    // Tracks only accumulated Retry-After sleep time, not wall-clock time
    // spent inside individual fetch attempts — `maxQueueWaitMs` bounds the
    // queue wait specifically, distinct from `requestTimeoutMs` bounding a
    // single attempt.
    let elapsedWaitMs = 0;

    for (;;) {
      const response = await this.attempt(body, idempotencyKey, requestTimeoutMs);

      if (response.ok) {
        return await this.parseResponse(response);
      }

      if (RETRYABLE_STATUSES.has(response.status)) {
        // Distinguishes "Feihoa is rate-limiting/queue-throttling us"
        // (visible as a rising retry rate, well before any call actually
        // fails) from "a single request genuinely hung" — the outer
        // `InstrumentedChatModel.operationDurationHistogram` only records
        // total wall time, which conflates the two.
        this.retryCounter?.add(1, { status: String(response.status) });

        const parsedWaitMs = parseRetryAfterMs(response.headers.get("retry-after"));
        const remainingBudgetMs = Math.max(0, maxQueueWaitMs - elapsedWaitMs);
        // The security-critical clamp: never sleep past the remaining
        // budget in one uninterrupted wait, even if the provider (or a
        // MITM) returns an enormous Retry-After value.
        const clampedWaitMs = Math.min(parsedWaitMs, remainingBudgetMs);

        await this.sleepFn(clampedWaitMs);
        elapsedWaitMs += clampedWaitMs;

        if (elapsedWaitMs >= maxQueueWaitMs) {
          // Enforced DURING the wait (the clamp above), and checked
          // immediately after it completes — never checked only after a
          // potentially-huge, unclamped sleep.
          throw new FeihoaQueueTimeoutError(maxQueueWaitMs);
        }

        continue; // retry with the SAME Idempotency-Key
      }

      // Any other non-OK status: terminal, no retry — same
      // "not our job to retry twice" posture InstrumentedChatModel already
      // assumes of every RawChatModel. Status/statusText only, never
      // response body or header content (see "Diverges from lm-studio.ts"
      // below).
      throw new Error(`Feihoa request failed: ${response.status} ${response.statusText}`);
    }
  }

  private async attempt(body: string, idempotencyKey: string, requestTimeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);

    try {
      return await this.fetchFn(`${this.host}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${this.config.apiKey}`,
          "Idempotency-Key": idempotencyKey,
        },
        body,
        signal: controller.signal,
      });
    } catch (err) {
      // Only our own timer aborts this controller (nothing else holds a
      // reference to it), so an aborted signal at this point always means
      // "the per-attempt timeout fired" — same reasoning as
      // `LmStudioChatModel`.
      if (controller.signal.aborted) {
        throw new FeihoaRequestTimeoutError(requestTimeoutMs);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** **Diverges from `lm-studio.ts` on one point, deliberately** (see the
   * plan's "Security review"): the malformed-response error carries only
   * the HTTP status and the response body's byte length — never a
   * `JSON.stringify(body).slice(0, 200)` snippet of the body itself, unlike
   * `lm-studio.ts`'s equivalent error. Phase 2 of the plan surfaces this
   * exact error message directly in tenant-facing logs, and the response
   * body can echo back tenant document content sent in the prompt. */
  private async parseResponse(response: Response): Promise<RawCompletion> {
    const rawText = await response.text();

    let body: unknown;
    try {
      body = JSON.parse(rawText);
    } catch {
      body = null;
    }

    if (!isChatCompletionResponse(body)) {
      throw new Error(
        `Feihoa request failed: response body was not a chat-completion shape ` +
          `(status ${response.status}, ${Buffer.byteLength(rawText, "utf8")} bytes)`,
      );
    }

    const text = body.choices[0]?.message.content ?? "";

    return {
      text,
      usage: {
        // Omitted/missing fields default to zero, never null — TokenUsage's
        // canonical shape (llm-usage/domain) never carries a null count.
        inputTokens: body.usage?.prompt_tokens ?? 0,
        outputTokens: body.usage?.completion_tokens ?? 0,
        cachedInputTokens: body.usage?.prompt_tokens_details?.cached_tokens,
      },
    };
  }
}
