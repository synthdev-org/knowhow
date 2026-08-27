// Plain DTO (architecture rule 10) shared by the write port (`UsageEntry`)
// and the internal `llm-provider/` seam (`RawCompletion.usage`) — this is
// llm-usage/'s own copy since it is the canonical owner of the shape
// (spec-llm-observability.md "Ports"); `llm-provider/` imports it from this
// barrel rather than redeclaring it.
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /**
   * Provider-reported prompt-cache hits, billed at a different (usually
   * cheaper) rate where the provider supports it. Treated as a SUBSET of
   * `inputTokens` (the common provider convention), never additive to it —
   * see `pricing.ts`'s `computeCostUsd` doc comment for the judgment call
   * this reading required (no spec text fixes it explicitly).
   */
  cachedInputTokens?: number;
}
