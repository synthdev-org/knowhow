-- indexing/ owns this table (architecture rule 11). Per-container indexing
-- policy override (docs/plans/plan-container-indexing-policy.md Phase 1).
-- One row per (tenant, source, container_key) ONLY when an admin saved an
-- override; absence means "inherit tenant/source defaults". Each flag is
-- NULL = inherit, so a row can override just one field.
-- container_key is matched by exact, trimmed, case-sensitive equality (A10).
-- RLS verbatim from 0016.
CREATE TABLE container_indexing_policy (
  tenant_id       UUID NOT NULL,
  source          TEXT NOT NULL,          -- opaque, same as documents.source — no CHECK/enum
  container_key   TEXT NOT NULL,
  llm_enrichment  BOOLEAN NULL,
  layer2_enabled  BOOLEAN NULL,
  layer4_enabled  BOOLEAN NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source, container_key)
);

ALTER TABLE container_indexing_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE container_indexing_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON container_indexing_policy
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
