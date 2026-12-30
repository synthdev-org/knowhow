// RawChatModel adapter — dev default (spec-indexing.md "LLM provider
// abstraction"). OpenAI-compatible `/v1/chat/completions` endpoint, no auth.
// No business logic here (architecture rule 3 — adapters implement the
// domain-owned `RawChatModel` port; naming convention: `domain` defines
// `RawChatModel`, this adapter provides `LmStudioChatModel`).
//
// **Client-side concurrency gate**
// (docs/adr/0008-indexing-scoped-llm-provider.md's 2026-09-01 "lm-studio
// concurrency gate" amendment). `apps/server/src/main.ts` shares exactly
// ONE `LmStudioChatModel` instance across indexing's three enrichment
// consumers (`DocumentIngestService`, `BuildRaptorTree`, `DetectCommunities`)
// — and a SEPARATE one across search/wiki/reconciliation's general
// `enricher` (ADR 0008's "Decision": two instances, same physical backend).
// `RunDueSyncs`'s per-container/per-source `Promise.all` fan-out (commit
// `e841291`) plus `RaptorScheduler`/`CommunityDetectionScheduler` running on
// their own independent `IntervalScheduler` ticks mean indexing's three
// consumers can genuinely fire concurrently against the ONE shared
// `indexingRawChatModel` instance, with nothing today to stop them.
//
// Unlike Feihoa (`feihoa.ts`), LM Studio has no documented hard
// per-account concurrency limit that rejects a second request outright —
// this is a DIFFERENT, softer failure mode: a local model server typically
// loads one model and runs inference on it with limited real parallelism
// (CPU/GPU compute contention, not a queue that rejects). Concurrent calls
// don't get a 429/409; they instead silently compete for the same compute,
// which can push already-marginal per-call latency (cold starts observed at
// ~110s, against a 120s `DEFAULT_LM_STUDIO_TIMEOUT_MS`) over the timeout
// ceiling for BOTH callers instead of just slowing one — live dev evidence:
// multiple `LmStudioTimeoutError`s firing within seconds of each other
// (docker logs `knowhow-server-1`, 2026-09-01 08:07:11 and 08:07:28,
// each preceded by ~120s of in-flight time — i.e. two calls overlapping),
// consistent with contention-driven cascading timeouts rather than
// independent unrelated slow calls.
//
// The gate is a counting semaphore (`Semaphore`, size 1 by default)
// Feihoa's fix uses, applied for a different underlying reason: it isn't
// honoring an external rejection contract, it's simply not offering the
// shared local backend more concurrent work than it can usefully do at
// once, so a call that would otherwise contend and spuriously time out
// instead queues FIFO and gets a clean, uncontended attempt window. Because
// each `LmStudioChatModel` instance gates only ITSELF, this fixes
// intra-instance contention (indexing's three consumers against each
// other, and — as a side effect — the general instance's own consumers
// against each other) without creating any new cross-instance coupling: the
// indexing instance and the general instance remain two independent gates,
// exactly as before. A live wiki/search request therefore never queues
// behind indexing's bulk backfill traffic (different instance, different
// gate) — see the file-level "Known limitation" note in this ADR amendment
// for why that CROSS-instance gap is deliberately left open, not closed
// here. Unlike `feihoa.ts`'s gate, this one has no queue-wait ceiling of its
// own: LM Studio has no documented queue-wait SLA to budget against (unlike
// Feihoa's "allow at least 30 minutes"), and indexing's existing per-layer
// graceful degradation (`ingest-pipeline.ts`) already tolerates a queued
// call eventually failing its own `LLM_REQUEST_TIMEOUT_MS` once dequeued —
// adding a second, undocumented ceiling here would be speculative, not a
// fix for an observed gap.
//
// `DEFAULT_LM_STUDIO_TIMEOUT_MS` is intentionally left UNCHANGED by this
// fix. The observed timeouts were contention-driven (see above), not
// under-provisioned in isolation — the gate removes the contention at its
// source, so lengthening the per-call ceiling would only make a live
// user-facing wiki/search call wait longer per attempt without addressing
// why it was timing out.

import type { RawChatModel, RawCompletion } from "../domain/raw-chat-model.js";
import { Semaphore } from "./semaphore.js";

export interface LmStudioConfig {
  /** `LLM_BASE_URL` — the OpenAI-compatible `/v1` endpoint, e.g.
   * `http://localhost:1234/v1`. Also surfaced verbatim as `.host`. */
  baseUrl: string;
  /** `LLM_MODEL` — whatever model id is currently loaded locally. */
  model: string;
  /** `LLM_REQUEST_TIMEOUT_MS` — client-side request timeout, aborted via
   * `AbortController`. Defaults to `DEFAULT_LM_STUDIO_TIMEOUT_MS`. Deliberately
   * generous: LM Studio's idle-unload means a "cold start" model (re)load can
   * itself take on the order of a minute or more before the completion even
   * starts streaming (observed ~110s end-to-end for a real page-synthesis
   * call) — this bounds an actually-hung request, not a slow-but-alive one. */
  timeoutMs?: number;
  /** `LLM_MAX_CONCURRENCY` — calls in flight against this instance at once.
   * Defaults to 1 (the ADR 0008 gate); raise it only if the backend really
   * serves requests in parallel (e.g. LM Studio parallel slots, a hosted API). */
  maxConcurrency?: number;
  /** Forwarded verbatim as the request's `chat_template_kwargs` when set (e.g. `{ enable_thinking: false }` to stop a
   * reasoning model thinking before it answers). Omitted from the request when unset, so default behaviour is unchanged. */
  chatTemplateKwargs?: Record<string, unknown>;
}

/** Default request timeout (ms) — comfortably above the ~110s observed
 * cold-start latency (LM Studio idle-unload followed by a model reload)
 * so a legitimate cold start never spuriously times out, while still
 * bounding a truly hung request. Overridable per `LmStudioConfig.timeoutMs`
 * (`LLM_REQUEST_TIMEOUT_MS`). */
export const DEFAULT_LM_STUDIO_TIMEOUT_MS = 120_000;

/** Typed timeout error (architecture rule 12 — port callers must handle
 * cross-module/network failures explicitly, not as opaque errors) so a
 * caller can `instanceof`-discriminate a client-side timeout from a generic
 * network/parse failure. Deliberately fail-fast, no retry/partial-content
 * degrade — that's out of scope here (see this file's module doc). */
export class LmStudioTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`lm-studio request timed out after ${timeoutMs}ms (see LLM_REQUEST_TIMEOUT_MS)`);
    this.name = "LmStudioTimeoutError";
  }
}

interface OpenAiChatCompletionResponse {
  choices: Array<{ message: { content: string | null } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

/** Some deployments (observed: LM Studio hitting an unrecognized path, e.g.
 * a `baseUrl` missing its `/v1` suffix) answer a malformed/unroutable
 * request with HTTP 200 and an error-shaped JSON body instead of a non-OK
 * status — `response.ok` alone can't catch this. Without this check,
 * `body.choices[0]` throws an opaque `TypeError` that gives no hint the
 * response was never a real completion. */
function isChatCompletionResponse(body: unknown): body is OpenAiChatCompletionResponse {
  return (
    typeof body === "object" &&
    body !== null &&
    Array.isArray((body as { choices?: unknown }).choices) &&
    (body as OpenAiChatCompletionResponse).choices.every(
      (choice) => typeof choice === "object" && choice !== null && typeof choice.message === "object" && choice.message !== null,
    )
  );
}

/** Minimal fetch subset this adapter needs — kept injectable (defaults to
 * the global `fetch`) so unit tests can fake the transport without spinning
 * up a real server, per rule-testing rule 4 ("fakes/mocks only at ports").
 * The real-transport proof is the integration contract suite
 * (raw-chat-model.integration.test.ts), which drives this adapter against a
 * real local HTTP server instead. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export class LmStudioChatModel implements RawChatModel {
  readonly provider = "lm-studio" as const;
  readonly model: string;
  readonly host: string;

  // Concurrency gate (see this file's header comment): calls queue FIFO behind
  // `LmStudioConfig.maxConcurrency` slots (default 1) instead of contending
  // for the same local backend.
  private readonly gate: Semaphore;

  constructor(
    private readonly config: LmStudioConfig,
    private readonly fetchFn: FetchLike = fetch,
  ) {
    this.model = config.model;
    this.host = config.baseUrl;
    this.gate = new Semaphore(config.maxConcurrency ?? 1);
  }

  /** Public entry point — queues behind the concurrency gate (see `gate`). */
  generateRaw(prompt: string, opts?: { maxTokens?: number }): Promise<RawCompletion> {
    return this.gate.run(() => this.generateRawExclusive(prompt, opts));
  }

  /** The actual call — everything `generateRaw` did before the concurrency
   * gate was added. Never called directly; only ever reached holding the
   * gate acquired by `generateRaw` above. */
  private async generateRawExclusive(prompt: string, opts?: { maxTokens?: number }): Promise<RawCompletion> {
    const response = await this.postCompletion(prompt, opts);

    if (!response.ok) {
      throw new Error(`lm-studio request failed: ${response.status} ${response.statusText}`);
    }

    const body: unknown = await response.json();
    if (!isChatCompletionResponse(body)) {
      throw new Error(
        `lm-studio request failed: response body was not a chat-completion shape — ` +
          `check LLM_BASE_URL includes the /v1 path (got: ${JSON.stringify(body).slice(0, 200)})`,
      );
    }
    const text = body.choices[0]?.message.content ?? "";

    return { text, usage: toTokenUsage(body.usage) };
  }

  /** POSTs the prompt, translating our own timeout abort into the typed error. */
  private async postCompletion(prompt: string, opts?: { maxTokens?: number }): Promise<Response> {
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_LM_STUDIO_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await this.fetchFn(`${this.host}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          messages: [{ role: "user", content: prompt }],
          max_tokens: opts?.maxTokens,
          ...(this.config.chatTemplateKwargs !== undefined ? { chat_template_kwargs: this.config.chatTemplateKwargs } : {}),
        }),
        signal: controller.signal,
      });
    } catch (err) {
      // Only our own timer aborts this controller (nothing else holds a
      // reference to it), so an aborted signal at this point always means
      // "the timeout fired", not some other caller-supplied cancellation —
      // safe to translate unconditionally into the typed timeout error.
      if (controller.signal.aborted) {
        throw new LmStudioTimeoutError(timeoutMs);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
    return response;
  }
}

function toTokenUsage(usage: OpenAiChatCompletionResponse["usage"]): RawCompletion["usage"] {
  // Omitted/missing fields default to zero, never null — TokenUsage's
  // canonical shape (llm-usage/domain) never carries a null count.
  return {
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens,
  };
}
