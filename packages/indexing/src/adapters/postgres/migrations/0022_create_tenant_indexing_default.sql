-- indexing/ owns this table (architecture rule 11). Tenant-level default for
-- containers with no policy row (docs/plans/plan-container-indexing-policy.md
-- Phase 1, A1). Absence of a row means true (today's behaviour). RLS verbatim
-- from 0016.
CREATE TABLE tenant_indexing_default (
  tenant_id               UUID PRIMARY KEY,
  llm_enrichment_default  BOOLEAN NOT NULL DEFAULT true,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE tenant_indexing_default ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_indexing_default FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_indexing_default
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
