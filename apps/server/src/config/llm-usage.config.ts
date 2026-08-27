// Config namespace: LLM_USAGE_* (docs/plans/plan-phase-0.md §D3; architecture
// rule 13 — reads only its own module's env vars).
//
// Phase 0 stub: `llm-usage/` (per-call, per-tenant usage/cost ledger,
// spec-llm-observability.md) has no adapter yet. Only a top-level enable
// toggle exists today.

export interface LlmUsageConfig {
  enabled: boolean;
}

export function loadLlmUsageConfig(): LlmUsageConfig {
  return {
    enabled: process.env.LLM_USAGE_ENABLED === "true",
  };
}
