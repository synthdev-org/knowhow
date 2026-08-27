// Config namespace: EMBEDDING_* (docs/plans/plan-phase-0.md §D3; architecture
// rule 13 — reads only its own module's env vars).
//
// Phase 0 stub: `embedding/`'s local-embedding adapter (`@xenova/transformers`,
// ADR 0001) is not implemented yet — only the model-id knob is surfaced.

export interface EmbeddingConfig {
  model?: string;
}

export function loadEmbeddingConfig(): EmbeddingConfig {
  return {
    model: process.env.EMBEDDING_MODEL,
  };
}
