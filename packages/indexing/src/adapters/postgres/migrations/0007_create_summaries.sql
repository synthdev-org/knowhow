-- indexing/ owns this table (architecture rule 11). Layer 3
-- (plan-phase-5.md "Layer 3 — RAPTOR summaries"; spec-indexing.md "Data
-- model"). One row per RAPTOR-tree summary node: level 0 = a direct chunk
-- cluster's summary, increasing level = a higher-altitude summary over the
-- prior level's own summaries. No `fact_context` row exists for a summary
-- (it aggregates many facts — scope/temporal/epistemic are meaningless over
-- a mixed cluster and deliberately not aggregated); `metadata.sensitivity`
-- carries the ONE hard-filter-relevant signal a summary still needs — the
-- MOST RESTRICTIVE sensitivity among its member chunks (spec-indexing.md
-- "Retrieval interplay") — computed by BuildRaptorTree
-- (domain/raptor-sensitivity.ts) and read by PgIndexQuery.searchCandidates's
-- `summary` arm (pg-index-query.ts) as the ONLY hard filter applied to this
-- table.

CREATE TABLE summaries (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,
  level       INT  NOT NULL,             -- 0 = direct chunk cluster, increasing = higher altitude
  content     TEXT NOT NULL,
  source      TEXT,                      -- optional source-type filter this summary covers; unset at MVP (see BuildRaptorTree)
  chunk_ids   UUID[] NOT NULL,
  metadata    JSONB NOT NULL DEFAULT '{}',  -- incl. max member sensitivity (see Retrieval interplay)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE summaries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON summaries
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_summaries_tenant ON summaries (tenant_id);
-- Backs PgRaptorStore.loadSummaryVectors(tenantID, level) — the recursion
-- step's own read pattern (WHERE tenant_id = $1 AND level = $2).
CREATE INDEX idx_summaries_tenant_level ON summaries (tenant_id, level);
