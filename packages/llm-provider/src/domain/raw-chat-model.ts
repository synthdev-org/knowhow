// Freeze-#1 contract (docs/plans/plan-phase-1.md "3. llm-provider/"; canonical
// register: docs/plans/plan-seams.md). Owned here per architecture rule 3.

// Imported (not redeclared) — `llm-usage/domain` is the canonical owner of
// this shape (plan-seams.md register); `llm-provider/`'s adapters import it
// from there rather than keeping a parallel copy that could drift.
import type { TokenUsage } from "@knowhow/llm-usage";

// INTERNAL seam — `enrichment/` never sees this interface, only
// `InstrumentedChatModel` (chat-model/instrumented.ts) does. It
// exists so usage recording can reach raw token counts without leaking
// `{ data, usage }` into enrichment's call sites
// (spec-llm-observability.md "Why a third, lower-level interface"). Each
// provider adapter (lm-studio.ts / bedrock.ts / vertex.ts) implements this,
// never the public `ChatModel` port directly.
export interface RawChatModel {
  /** 'lm-studio' | 'bedrock' | 'vertex' */
  readonly provider: string;
  /** Resolved model id/ARN for this provider (e.g. BEDROCK_MODEL_ID). */
  readonly model: string;
  /**
   * The actual endpoint reached, captured verbatim, never inferred after the
   * fact: `LLM_BASE_URL` (lm-studio) | `BEDROCK_REGION` (bedrock) |
   * `VERTEX_LOCATION` (vertex).
   */
  readonly host: string;

  generateRaw(prompt: string, opts?: { maxTokens?: number }): Promise<RawCompletion>;
}

/** Plain DTO (architecture rule 10) — unparsed model output + token usage. */
export interface RawCompletion {
  /** Unparsed model output text. `InstrumentedChatModel` parses this as JSON. */
  text: string;
  usage: TokenUsage;
}
