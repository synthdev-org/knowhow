-- llm-usage/ owns this table too (architecture rule 11). Global catalog —
-- NOT tenant-scoped, NO RLS, same reasoning as tenancy.tenant
-- (docs/plans/plan-phase-1.md "2. llm-usage/"; spec-llm-observability.md
-- "Data model"). Effective-dated so a price change never rewrites the cost
-- already recorded against calls made under the old price.

CREATE TABLE llm_pricing (
  provider                    TEXT NOT NULL,
  model                       TEXT NOT NULL,
  input_cost_per_1k           NUMERIC(12,6) NOT NULL,
  output_cost_per_1k          NUMERIC(12,6) NOT NULL,
  cached_input_cost_per_1k    NUMERIC(12,6),   -- NULL = same rate as input_cost_per_1k
  effective_from              TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, model, effective_from)
);

CREATE INDEX idx_llm_pricing_lookup ON llm_pricing (provider, model, effective_from DESC);
