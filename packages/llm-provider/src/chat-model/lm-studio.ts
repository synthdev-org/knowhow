// RawChatModel adapter — dev default (spec-indexing.md "LLM provider
// abstraction"). OpenAI-compatible `/v1/chat/completions` endpoint, no auth.
// No business logic here (architecture rule 3 — adapters implement the
// domain-owned `RawChatModel` port; naming convention: `domain` defines
// `RawChatModel`, this adapter provides `LmStudioChatModel`).

import type { RawChatModel, RawCompletion } from "../domain/raw-chat-model.js";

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

  constructor(
    private readonly config: LmStudioConfig,
    private readonly fetchFn: FetchLike = fetch,
  ) {
    this.model = config.model;
    this.host = config.baseUrl;
  }

  async generateRaw(prompt: string, opts?: { maxTokens?: number }): Promise<RawCompletion> {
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
