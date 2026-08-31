// RawChatModel adapter — indexing-scoped queued-inference provider
// (docs/plans/plan-feihoa-indexing-provider.md Phase 3; ADR 0008; rebuilt
// around SSE streaming by docs/plans/plan-update-feihoa.md Phase 2). Feihoa's
// inference is queued: a `429`/`503`/`409` response means "retry after the
// given delay, still processing", not a hard failure. Feihoa is also a
// best-effort service in the more mundane sense — connections get
// dropped/reset mid-request, not just rate-limited — so a transport-level
// failure from `fetch` itself (including our own time-to-first-chunk
// timeout) is retried exactly like a retryable HTTP response, against the
// same `maxQueueWaitMs` budget, rather than failing the whole call on the
// first hiccup (see `generateRaw`'s retry loop). No business logic here
// (architecture rule 3 — adapters implement the domain-owned `RawChatModel`
// port; naming convention: `domain` defines `RawChatModel`, this adapter
// provides `FeihoaChatModel`).
//
// `409` was added to the retryable set from live evidence, not documentation
// — Feihoa's docs don't stipulate 409/concurrency-limit semantics precisely,
// though they do now confirm the underlying behavior (see below). A direct
// `curl` against the real account returned
// `{"error":{"type":"rate_limit_error","code":"account_concurrency_limit",
// "message":"Your current generation is still running..."}}`, and our own
// logs independently show repeated `409 Conflict` responses under the exact
// same Idempotency-Key we'd just retried — i.e. Feihoa serializes
// generations per account (only one in flight), and aborting our side does
// NOT cancel the generation server-side. A `409` here is retried with the
// same default backoff used for a headerless 429/503 (Feihoa's docs don't
// specify a `Retry-After` for it either).
//
// **Transport model: one SSE stream, consumed incrementally, bounded by two
// independent timeout axes** (see docs/plans/plan-update-feihoa.md — this
// corrects the original single-shot-JSON design, which was built against
// undocumented behavior later found to be wrong via live testing +
// https://feihoa.com/docs):
//   - **Time-to-first-chunk** (`requestTimeoutMs` /
//     `FEIHOA_REQUEST_TIMEOUT_MS`) bounds connecting and getting the FIRST
//     SSE frame — nothing has been generated yet, so firing here is
//     RETRYABLE, funneled through the exact same `waitOrThrowCeiling`
//     machinery as a retryable HTTP response (same Idempotency-Key reuse,
//     same `retryCounter` labeling). Short by default (see
//     `DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS`) — a slow time-to-first-chunk is
//     exactly the case where a reconnect-and-retry is still cheap and safe.
//   - **Chunk-gap timeout** (`chunkGapTimeoutMs` /
//     `FEIHOA_CHUNK_GAP_TIMEOUT_MS`) bounds silence between SSE frames once
//     streaming has started, per Feihoa's own docs ("allow at least 30
//     minutes overall", "30 seconds" between chunks — read together with a
//     real `curl` against the account showing a fast `200` then a body that
//     trickles/hangs for minutes). Firing here is TERMINAL — no retry, no
//     `waitOrThrowCeiling` call — thrown directly out of `generateRaw` as
//     `FeihoaStreamStalledError`. Design decision (not this file's to
//     re-litigate, see the plan): once a stream has delivered at least one
//     real content chunk, retrying would re-collide with the account's
//     concurrency limit (the original generation may still be in flight
//     server-side even though our read stalled) and would discard whatever
//     partial output was already produced, for nothing.
//   - `maxQueueWaitMs` (`FEIHOA_MAX_QUEUE_WAIT_MS`) continues to bound the
//     TOTAL wall-clock time this call is willing to spend end-to-end — it
//     still governs the pre-first-chunk retry loop exactly as before, and
//     additionally now acts as a defense-in-depth backstop on total
//     streaming duration, even though a chunk-gap stall is expected to catch
//     a truly stuck stream well before that ceiling in practice. Real
//     elapsed time is tracked from an injectable clock (`nowFn`), and each
//     pre-first-chunk attempt's own timeout is clamped to whatever budget
//     remains before it even starts — never checked only after a
//     potentially-huge sleep/attempt already completed (see "Security
//     review" in the original plan: an oversized/malicious `Retry-After` —
//     or a slow attempt — must never produce an unbounded wait).
//
// Implementation note: both timeout axes reuse ONE `AbortController`/timer
// per attempt (see `attempt()`'s `rearmTimer`) — armed first for
// time-to-first-chunk, then cleared and re-armed for the chunk-gap duration
// after every SSE frame once streaming has started (see `parseResponse`'s
// `hasReceivedFirstChunk` tracking). This mirrors the "one controller guards
// headers AND body, cleared exactly once by the caller" discipline this file
// already used before this rewrite.

import { randomUUID } from "node:crypto";

import { createParser } from "eventsource-parser";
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
  /** `FEIHOA_MAX_QUEUE_WAIT_MS` — total budget this call will spend across
   * every pre-first-chunk retry (backoff sleeps AND attempt duration
   * combined), plus a defense-in-depth backstop on total streaming
   * duration. Defaults to `DEFAULT_FEIHOA_MAX_QUEUE_WAIT_MS`. */
  maxQueueWaitMs?: number;
  /** `FEIHOA_REQUEST_TIMEOUT_MS` — client-side timeout for time-to-first-
   * chunk (connecting + receiving the FIRST SSE frame), aborted via
   * `AbortController`. Firing here is retried like any other pre-first-chunk
   * transient failure. Defaults to `DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS`. */
  requestTimeoutMs?: number;
  /** `FEIHOA_CHUNK_GAP_TIMEOUT_MS` — client-side timeout for silence
   * between SSE frames once streaming has started (re-armed after every
   * frame). Firing here is TERMINAL — no retry — and throws
   * `FeihoaStreamStalledError` directly out of `generateRaw`. Defaults to
   * `DEFAULT_FEIHOA_CHUNK_GAP_TIMEOUT_MS`. */
  chunkGapTimeoutMs?: number;
}

/** The docs say "allow at least 30 minutes overall" for a generation — 35
 * minutes keeps that as a floor with headroom rather than a knife-edge
 * default, while still being a real, finite ceiling (never truly unbounded,
 * preserving the original ADR's security posture). `sync-container.ts`
 * processes documents sequentially, so this ceiling is paid once per slow
 * document in a sync batch, not once per sync tick — see ADR 0008's amended
 * "Short default wait-ceiling tradeoff" consequence for why that's now a
 * more acute tradeoff than originally reasoned, and still out of this file's
 * scope to redesign. Overridable via `FEIHOA_MAX_QUEUE_WAIT_MS` without a
 * code change. */
export const DEFAULT_FEIHOA_MAX_QUEUE_WAIT_MS = 2_100_000;

/** Bounds time-to-first-chunk only (connecting + receiving the FIRST SSE
 * frame) — NOT a whole response, unlike this constant's pre-streaming
 * meaning. Short by default: once retrying is only ever a pre-first-chunk,
 * nothing-generated-yet action, there's no reason to wait long before
 * trying again — a slow time-to-first-chunk is exactly the case where a
 * reconnect-and-retry is cheap and safe. `generateRaw` additionally clamps
 * this down to whatever `maxQueueWaitMs` budget actually remains before
 * starting each attempt, so this value is a per-attempt ceiling, never a way
 * to exceed the overall budget. Overridable via `FEIHOA_REQUEST_TIMEOUT_MS`. */
export const DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS = 30_000;

/** Bounds silence between SSE frames once streaming has started, re-armed
 * after every frame. Taken directly from Feihoa's own docs' chunk-delivery
 * figure. Firing here is TERMINAL, not retried (see the file header comment)
 * — deliberately NOT clamped against `maxQueueWaitMs` the way a retry
 * backoff is, since there is nothing left to retry once it fires.
 * Overridable via `FEIHOA_CHUNK_GAP_TIMEOUT_MS`. */
export const DEFAULT_FEIHOA_CHUNK_GAP_TIMEOUT_MS = 30_000;

/** Caps total bytes read from an SSE stream before the accumulated content
 * is treated as malformed/oversized rather than parsed further. A streaming
 * accumulator is more exposed to unbounded-length input than the old
 * single-shot body ever was (a compromised/MITM'd endpoint can stream
 * indefinitely, not just return one oversized blob) — see the plan's
 * "Security review". 1MB, a fresh constant with no existing analog in this
 * codebase to reuse. */
export const MAX_ACCUMULATED_BYTES = 1_000_000;

/** Used when a retryable response is missing a `Retry-After` header or it
 * doesn't parse — the docs don't say what to do here, and failing the whole
 * call on a missing header would be more surprising than a short default
 * wait (see the plan's "Assumptions"). Also used as the backoff before
 * retrying a transport-level failure, a `409`, or a time-to-first-chunk
 * timeout, none of which carries a `Retry-After` header at all. */
const DEFAULT_RETRY_AFTER_MS = 5_000;

/** `429`/`503` are the two statuses `Retry-After` applies to and that
 * Feihoa's "unavailable request" retry wording matches (see the plan's
 * "Assumptions" — the docs name `Retry-After` conceptually but never
 * enumerate which statuses carry it). `409` was added from live evidence,
 * later confirmed in substance (if not exact status code) by Feihoa's own
 * docs describing the `account_concurrency_limit` behavior — the real
 * service returns `409 Conflict`/`account_concurrency_limit` when a retry
 * under the same Idempotency-Key collides with a generation Feihoa still
 * considers in flight, which is a "try again shortly" signal even though
 * it's a different status code than the two the docs formally name. */
const RETRYABLE_STATUSES = new Set([429, 503, 409]);

/** Typed timeout error for time-to-first-chunk (readonly `timeoutMs` field,
 * mirroring `LmStudioTimeoutError`) — lets a caller `instanceof`-
 * discriminate a client-side time-to-first-chunk timeout from the distinct
 * queue-wait-ceiling timeout and the distinct, terminal stream-stall error
 * below. */
export class FeihoaRequestTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Feihoa request timed out after ${timeoutMs}ms waiting for the first chunk (see FEIHOA_REQUEST_TIMEOUT_MS)`);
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

/** Thrown when the chunk-gap timeout fires AFTER at least one real SSE
 * content chunk has already arrived — TERMINAL, never retried (see the file
 * header comment's design-decision note). **The `.message` must NOT contain
 * the literal substring `"timeout"` or `"timed out"`**, deliberately —
 * `InstrumentedChatModel`'s `classifyProviderError`
 * (`chat-model/instrumented.ts`) checks for that substring first, and a
 * mid-stream stall is a distinct outcome from `'timeout'`'s existing
 * meaning in this codebase's usage-ledger vocabulary ("we gave up waiting,
 * might work if retried later" — `FeihoaQueueTimeoutError`'s meaning). A
 * mid-stream stall means partial generation was lost and this specific call
 * is simply done, which must bucket as `'provider_error'` instead (see
 * `instrumented.test.ts`'s sibling classification test). */
export class FeihoaStreamStalledError extends Error {
  constructor(readonly gapTimeoutMs: number) {
    // Deliberately never spells out the config var name here (it contains
    // the substring "TIMEOUT") — see this class's own doc comment above.
    super(`Feihoa stream stalled: no further chunks arrived after ${gapTimeoutMs}ms of an active generation; not retried`);
    this.name = "FeihoaStreamStalledError";
  }
}

/** Minimal shape read from each parsed OpenAI-compatible streaming chunk's
 * JSON `data` payload. Deliberately lenient beyond "is this an object" —
 * unlike the old single-shot `isChatCompletionResponse` check, a streaming
 * chunk's `choices` array can legitimately be empty (some OpenAI-compatible
 * servers put `usage` on a final chunk with `choices: []` when
 * `stream_options.include_usage` is set) — the docs don't say which shape
 * Feihoa uses, so this doesn't reject on that basis. */
interface FeihoaStreamChunk {
  choices?: Array<{ delta?: { content?: string | null } }>;
  usage?:
    | {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      }
    | null;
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
  // Distinguishable operationally from `retryCounter`: a rising
  // `retryCounter` means "queuing/rate-limited, but eventually gets through
  // on retry"; a rising `streamStallCounter` means "streams keep stalling
  // mid-generation" — a mid-stream stall is never retried, so without this
  // dedicated counter it would be invisible to anyone watching only
  // `retryCounter`.
  private readonly streamStallCounter: Counter | undefined;

  constructor(
    private readonly config: FeihoaConfig,
    private readonly fetchFn: FetchLike = fetch,
    // Injectable so unit tests never do a real sleep (rule-testing rule 6).
    // Defaults to a real timer-backed sleep, same posture as
    // `LmStudioChatModel`'s `fetchFn` default.
    private readonly sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    meter?: Meter,
    // Injectable clock backing the queue-wait ceiling's wall-clock budget
    // tracking (see the file header comment) — defaults to the real clock;
    // tests inject a deterministic fake instead of depending on real elapsed
    // time (rule-testing rule 6 applies to clocks the same way it applies to
    // sleeps).
    private readonly nowFn: () => number = () => Date.now(),
  ) {
    this.model = config.model;
    this.host = config.baseUrl;
    this.retryCounter = meter?.createCounter("knowhow.llm_provider.feihoa.retry_total", {
      description: "Retryable (429/503/409/time-to-first-chunk) Feihoa attempts retried after a Retry-After wait.",
      unit: "{retry}",
    });
    this.streamStallCounter = meter?.createCounter("knowhow.llm_provider.feihoa.stream_stall_total", {
      description: "Feihoa SSE streams that stalled mid-generation (chunk-gap timeout fired after at least one chunk arrived); never retried.",
      unit: "{stall}",
    });
  }

  async generateRaw(prompt: string, opts?: { maxTokens?: number }): Promise<RawCompletion> {
    const requestTimeoutMs = this.config.requestTimeoutMs ?? DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS;
    const chunkGapTimeoutMs = this.config.chunkGapTimeoutMs ?? DEFAULT_FEIHOA_CHUNK_GAP_TIMEOUT_MS;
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
    // hot path of every enrichment call that queues. `stream: true` is
    // always sent, never omitted (finding #2 of the plan's "Why this plan
    // exists": an omitted `stream` field is the leading theory for why the
    // non-streaming adapter sometimes received a body it couldn't parse).
    const body = JSON.stringify({
      model: this.model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: opts?.maxTokens,
      stream: true,
    });

    // Real wall-clock elapsed time for the WHOLE call — every attempt's own
    // duration counts against the budget, not just accumulated backoff-sleep
    // time (see the file header comment: with the pre-streaming design,
    // `requestTimeoutMs` sat close to `maxQueueWaitMs`, so a sleep-only
    // counter would have let several near-`requestTimeoutMs`-length attempts
    // chain together far past the stated ceiling; the streaming design keeps
    // the same real-elapsed-time tracking regardless).
    const startMs = this.nowFn();
    const remainingBudgetMs = (): number => Math.max(0, maxQueueWaitMs - (this.nowFn() - startMs));

    // Sleeps out one transient-failure backoff, clamped to whatever budget
    // actually remains, and throws `FeihoaQueueTimeoutError` once that
    // budget is exhausted. The one place every retryable, PRE-FIRST-CHUNK
    // failure shape funnels through — a retryable HTTP response, a
    // dropped/reset connection, or our own time-to-first-chunk timeout
    // firing — so the ceiling is enforced identically no matter which shape
    // "Feihoa is struggling right now" actually took. A chunk-gap stall
    // (post-first-chunk) never reaches this — it's terminal, see
    // `generateRaw`'s catch around `parseResponse` below.
    const waitOrThrowCeiling = async (waitMs: number): Promise<void> => {
      // The security-critical clamp: never sleep past the remaining budget
      // in one uninterrupted wait, even if the provider (or a MITM) returns
      // an enormous Retry-After value.
      const clampedWaitMs = Math.min(waitMs, remainingBudgetMs());
      await this.sleepFn(clampedWaitMs);

      if (remainingBudgetMs() <= 0) {
        // Enforced DURING the wait (the clamp above), and checked
        // immediately after it completes — never checked only after a
        // potentially-huge, unclamped sleep.
        throw new FeihoaQueueTimeoutError(maxQueueWaitMs);
      }
    };

    for (;;) {
      // Checked BEFORE starting a new attempt, not just after backoffs —
      // and used to clamp this attempt's own time-to-first-chunk timeout to
      // whatever budget is actually left, so one attempt can never itself
      // run past the overall ceiling regardless of how large
      // `requestTimeoutMs` is configured.
      const budgetBeforeAttemptMs = remainingBudgetMs();
      if (budgetBeforeAttemptMs <= 0) {
        throw new FeihoaQueueTimeoutError(maxQueueWaitMs);
      }
      const perAttemptTimeoutMs = Math.min(requestTimeoutMs, budgetBeforeAttemptMs);

      let attempt: {
        response: Response;
        controller: AbortController;
        clearTimer: () => void;
        rearmTimer: (ms: number) => void;
      };
      try {
        attempt = await this.attempt(body, idempotencyKey, perAttemptTimeoutMs);
      } catch (err) {
        // Transport-level failure — our own time-to-first-chunk timeout
        // (`FeihoaRequestTimeoutError`) OR a raw network fault (dropped/reset
        // connection, DNS hiccup, "fetch failed"/"terminated" from a
        // best-effort upstream that just stops responding mid-request).
        // Neither is a 429/503 response, so neither hit the retry branch
        // below without this — a single hung or dropped attempt would
        // otherwise end the whole call immediately, defeating the entire
        // point of `maxQueueWaitMs` for exactly the failure shape a
        // best-effort, unreliable provider actually produces (observed
        // live: a connection sitting open for minutes before the socket was
        // torn down, surfacing as an uncaught `TypeError: terminated`).
        // Retried the same way a retryable HTTP response is: same budget,
        // same clamp, same ceiling, using the same default backoff already
        // used when a 429/503 carries no `Retry-After` header (no header to
        // parse here either).
        this.retryCounter?.add(1, {
          status: "transport_error",
          errorName: err instanceof Error ? err.name : "unknown",
        });
        await waitOrThrowCeiling(DEFAULT_RETRY_AFTER_MS);
        continue; // retry with the SAME Idempotency-Key
      }

      const { response, controller, clearTimer, rearmTimer } = attempt;
      try {
        if (response.ok) {
          try {
            // Still guarded by the SAME per-attempt controller/timer
            // `attempt()` started — deliberately not cleared until the
            // stream is fully consumed (see `attempt()`'s own comment) or
            // re-armed for the chunk-gap axis once streaming has started
            // (see `parseResponse`). Confirmed against the real Feihoa
            // service: it can return a fast `200` status and then trickle
            // or hang on the body for minutes.
            return await this.parseResponse(response, controller, rearmTimer, perAttemptTimeoutMs, chunkGapTimeoutMs);
          } catch (err) {
            if (err instanceof FeihoaRequestTimeoutError) {
              // Fired before any real chunk arrived — safe, cheap to retry.
              this.retryCounter?.add(1, { status: "transport_error", errorName: err.name });
              await waitOrThrowCeiling(DEFAULT_RETRY_AFTER_MS);
              continue; // retry with the SAME Idempotency-Key
            }
            if (err instanceof FeihoaStreamStalledError) {
              // TERMINAL — at least one real chunk already arrived, so
              // retrying would risk colliding with a generation Feihoa may
              // still consider in flight, and would discard whatever
              // partial output was already produced, for nothing (see the
              // file header comment's design-decision note). No
              // `waitOrThrowCeiling` call, no retry — rethrown as-is.
              this.streamStallCounter?.add(1);
              throw err;
            }
            // A cleanly-read but malformed/wrong-shaped/oversized body — not
            // a transient disruption, surface immediately (matches the
            // existing malformed-response contract).
            throw err;
          }
        }

        if (RETRYABLE_STATUSES.has(response.status)) {
          // Distinguishes "Feihoa is rate-limiting/queue-throttling us"
          // (visible as a rising retry rate, well before any call actually
          // fails) from "a single request genuinely hung" — the outer
          // `InstrumentedChatModel.operationDurationHistogram` only records
          // total wall time, which conflates the two.
          this.retryCounter?.add(1, { status: String(response.status) });
          const parsedWaitMs = parseRetryAfterMs(response.headers.get("retry-after"));
          await waitOrThrowCeiling(parsedWaitMs);
          continue; // retry with the SAME Idempotency-Key
        }

        // Any other non-OK status: terminal, no retry — same
        // "not our job to retry twice" posture InstrumentedChatModel already
        // assumes of every RawChatModel. Status/statusText only, never
        // response body or header content (see "Diverges from lm-studio.ts"
        // below).
        throw new Error(`Feihoa request failed: ${response.status} ${response.statusText}`);
      } finally {
        clearTimer();
      }
    }
  }

  private async attempt(
    body: string,
    idempotencyKey: string,
    requestTimeoutMs: number,
  ): Promise<{
    response: Response;
    controller: AbortController;
    clearTimer: () => void;
    rearmTimer: (ms: number) => void;
  }> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimer = (ms: number) => {
      timer = setTimeout(() => controller.abort(), ms);
    };
    const clearTimer = () => {
      if (timer !== undefined) clearTimeout(timer);
    };
    // Re-armable so ONE controller/timer pair can guard both timeout axes in
    // sequence — time-to-first-chunk initially, then the chunk-gap duration
    // after every SSE frame once streaming has started (see
    // `parseResponse`). Clearing before re-setting keeps this idempotent no
    // matter how many times it's called.
    const rearmTimer = (ms: number) => {
      clearTimer();
      armTimer(ms);
    };

    armTimer(requestTimeoutMs);

    try {
      const response = await this.fetchFn(`${this.host}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${this.config.apiKey}`,
          "Idempotency-Key": idempotencyKey,
        },
        body,
        signal: controller.signal,
      });
      // Deliberately NOT cleared here — the timer/controller stays alive
      // through the caller reading/streaming the response body
      // (`generateRaw`'s `parseResponse` call), bounding time-to-first-chunk
      // (headers + first SSE frame), not just time-to-headers. Cleared or
      // re-armed by the caller from here on; cleared exactly once by
      // `generateRaw`'s `finally`, once this attempt is fully resolved
      // either way.
      return { response, controller, clearTimer, rearmTimer };
    } catch (err) {
      clearTimer();
      // Only our own timer aborts this controller (nothing else holds a
      // reference to it), so an aborted signal at this point always means
      // "the time-to-first-chunk timeout fired" — same reasoning as
      // `LmStudioChatModel`.
      if (controller.signal.aborted) {
        throw new FeihoaRequestTimeoutError(requestTimeoutMs);
      }
      throw err;
    }
  }

  /** **Diverges from `lm-studio.ts` on one point, deliberately** (see the
   * plan's "Security review"): every malformed/oversized-response error
   * carries only the HTTP status and the accumulated byte length — never a
   * snippet of the body/frame content itself, unlike `lm-studio.ts`'s
   * equivalent error. This error message surfaces directly in tenant-facing
   * logs (`ingest-pipeline.ts`'s `logEnrichmentFailure`), and the response
   * body can echo back tenant document content sent in the prompt.
   *
   * Consumes `response.body` as Server-Sent Events via `eventsource-parser`
   * rather than a single `response.text()` + `JSON.parse` — see the file
   * header comment for the two-timeout-axis design this implements.
   * `controller`/`rearmTimer` are the SAME per-attempt pair `attempt()`
   * created: initially armed for time-to-first-chunk, re-armed for the
   * chunk-gap duration after every real SSE frame once streaming has
   * started (`hasReceivedFirstChunk` below is what lets the `reader.read()`
   * catch site tell which of the two timeout errors to throw when the
   * controller's signal fires). */
  private async parseResponse(
    response: Response,
    controller: AbortController,
    rearmTimer: (ms: number) => void,
    requestTimeoutMs: number,
    chunkGapTimeoutMs: number,
  ): Promise<RawCompletion> {
    if (!response.body) {
      throw new Error(`Feihoa request failed: response body was not a chat-completion stream (status ${response.status}, 0 bytes)`);
    }

    let hasReceivedFirstChunk = false;
    // True once at least one real (non-`[DONE]`) SSE data frame has parsed
    // to valid JSON — distinct from `hasReceivedFirstChunk` only in that a
    // malformed first frame throws before either is meaningfully checked
    // again; kept separate for clarity at the "never actually delivered SSE
    // framing at all" check below.
    let sawAnyRealEvent = false;
    let streamDone = false; // saw a literal `data: [DONE]` event
    let text = "";
    let usage: FeihoaStreamChunk["usage"];
    let totalBytes = 0;

    const malformedError = (): Error =>
      new Error(`Feihoa request failed: response stream contained a malformed SSE data frame (status ${response.status}, ${totalBytes} bytes)`);

    // `onEvent` runs SYNCHRONOUSLY inside `parser.feed()` (no try/catch
    // around it in eventsource-parser's own implementation), so throwing
    // here propagates straight out of the `parser.feed()` call below,
    // straight out of this function — no separate flag-and-check dance
    // needed for the malformed-frame path.
    const parser = createParser({
      onEvent: (event) => {
        if (streamDone) return; // ignore anything after [DONE]
        if (event.data === "[DONE]") {
          streamDone = true;
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          throw malformedError();
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw malformedError();
        }

        const chunk = parsed as FeihoaStreamChunk;
        const deltaContent = chunk.choices?.[0]?.delta?.content;
        // A non-string, non-nullish `content` (e.g. a number) must not
        // silently survive into `text` — mirrors the old single-shot
        // `isChatCompletionResponse`'s equivalent guard.
        if (deltaContent !== undefined && deltaContent !== null && typeof deltaContent !== "string") {
          throw malformedError();
        }

        sawAnyRealEvent = true;
        hasReceivedFirstChunk = true;
        // Re-armed after EVERY real frame, not just the first — the
        // chunk-gap axis's whole point (see the file header comment).
        rearmTimer(chunkGapTimeoutMs);

        if (typeof deltaContent === "string") text += deltaContent;
        // Usage may appear on the first chunk, the final chunk, or not at
        // all — the docs don't say which for Feihoa (see the plan's
        // "Assumptions"). Whichever chunk carries a non-null `usage` wins;
        // a later non-null `usage` overwrites an earlier one, matching
        // "commonly the final chunk" as the practical default without
        // rejecting a first-chunk placement.
        if (chunk.usage != null) usage = chunk.usage;
      },
      // Comment/keep-alive lines (`:...`) are not content and not an error
      // — deliberately no `onComment` handler, so they're silently ignored
      // exactly like `onError` (unused) leaves unknown-field warnings
      // silently ignored too; neither is a signal this adapter needs to act
      // on.
    });

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    for (;;) {
      let readResult: Awaited<ReturnType<typeof reader.read>>;
      try {
        readResult = await reader.read();
      } catch (err) {
        // The same per-attempt AbortController that guards time-to-first-
        // chunk (see `attempt()`) also guards every subsequent chunk-gap
        // window — a real `fetch` implementation ties body consumption to
        // the same signal, so an abort firing mid-stream surfaces here.
        // `hasReceivedFirstChunk` is what lets us tell which axis fired:
        // nothing generated yet -> retryable time-to-first-chunk timeout;
        // at least one real chunk already arrived -> terminal stream stall.
        if (controller.signal.aborted) {
          if (hasReceivedFirstChunk) {
            throw new FeihoaStreamStalledError(chunkGapTimeoutMs);
          }
          throw new FeihoaRequestTimeoutError(requestTimeoutMs);
        }
        throw err;
      }

      if (readResult.done) break;

      totalBytes += readResult.value.byteLength;
      if (totalBytes > MAX_ACCUMULATED_BYTES) {
        // Same "status + byte length, never content" discipline as every
        // other error in this file — see this method's own doc comment.
        throw new Error(
          `Feihoa request failed: response stream exceeded the maximum accumulated size (status ${response.status}, ${totalBytes} bytes)`,
        );
      }

      parser.feed(decoder.decode(readResult.value, { stream: true }));
      if (streamDone) break;
    }

    // The stream ended without ever parsing a single real SSE event at all
    // — e.g. the server ignored `stream: true` and returned one bare
    // non-chunked JSON blob instead of proper SSE framing (the docs don't
    // rule this out). Fails into the SAME malformed-response error rather
    // than silently returning empty text.
    if (!sawAnyRealEvent) {
      throw new Error(`Feihoa request failed: response body was not a chat-completion stream (status ${response.status}, ${totalBytes} bytes)`);
    }

    return {
      text,
      usage: {
        // Omitted/missing fields default to zero, never null — TokenUsage's
        // canonical shape (llm-usage/domain) never carries a null count.
        inputTokens: usage?.prompt_tokens ?? 0,
        outputTokens: usage?.completion_tokens ?? 0,
        cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens,
      },
    };
  }
}
