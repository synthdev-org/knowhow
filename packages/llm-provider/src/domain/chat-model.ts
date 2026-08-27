// Freeze-#1 contract (docs/plans/plan-phase-1.md "3. llm-provider/"; canonical
// register: docs/plans/plan-seams.md — "ChatModel (+ internal RawChatModel) |
// llm-provider/ | enrichment (only)"). Owned here per architecture rule 3.

// Imported (not redeclared) — `llm-usage/domain` is the canonical owner
// (plan-seams.md register: "LlmCallContext | llm-usage/domain | llm-provider,
// enrichment"). Copying this shape and "fixing" its casing is exactly the
// mistake plan-phase-1.md's seam-issue 6 already had to correct once.
import type { LlmCallContext } from "@knowhow/llm-usage";

// PUBLIC port — this is what `enrichment/`'s single implementation depends
// on. `InstrumentedChatModel` (chat-model/instrumented.ts) is the
// SOLE implementer the composition root is ever allowed to wire in — never a
// raw provider adapter directly (spec-llm-observability.md's structural
// tracking guarantee). `context` carries `tenantId`/`callSite` for usage
// attribution only; it never changes generation behavior.
export interface ChatModel {
  /** 'lm-studio' | 'bedrock' | 'vertex' — forwarded from the wrapped RawChatModel. */
  readonly provider: string;
  readonly model: string;

  generateJSON<T>(
    prompt: string,
    context: LlmCallContext,
    opts?: { maxTokens?: number },
  ): Promise<T>;
}
