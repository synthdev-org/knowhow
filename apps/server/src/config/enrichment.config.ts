// Config namespace: ENRICHMENT_* (docs/plans/plan-phase-0.md §D3; architecture
// rule 13 — reads only its own module's env vars).
//
// Phase 0 stub: none of the five enrichment layers (prefix-fusion, HyDE,
// propositions, RAPTOR, GraphRAG — spec-indexing.md) exist yet; only a
// top-level enable toggle is surfaced today.

export interface EnrichmentConfig {
  enabled: boolean;
}

export function loadEnrichmentConfig(): EnrichmentConfig {
  return {
    enabled: process.env.ENRICHMENT_ENABLED === "true",
  };
}
