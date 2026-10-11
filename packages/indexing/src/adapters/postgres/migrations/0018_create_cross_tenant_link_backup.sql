-- indexing/ owns this table (architecture rule 11), same ownership rationale as
-- entities/links (0008/0009) and fact_conflicts (0012). This is the deletion
-- script's preferred backup target (docs/plans/plan-workstream-d.md Phase 2,
-- "Cross-tenant-leakage audit toolchain") — a row is written here by
-- `tools/delete-cross-tenant-links.ts` BEFORE it deletes the flagged `links`
-- row, so a mistaken deletion can be restored by hand from this table's
-- captured JSONB. `source_table` is carried explicitly (rather than assumed
-- to always be `links`) because the deletion script's own backup write is a
-- precondition for any delete, and a future companion script targeting a
-- different flagged table (should one ever exist) can reuse this same table
-- without a schema change.
--
-- Write-only from the deletion role's perspective: that role is granted
-- INSERT on this table only, never SELECT/UPDATE/DELETE (plan's "New dedicated
-- Postgres roles" — the delete-only role's grants are DELETE+SELECT(id) on
-- `links`, INSERT here, nothing broader). Reading a backed-up row back out
-- (for a manual restore) is an operator action against the database directly,
-- not something either audit-toolchain script does programmatically.
--
-- RLS'd identically to entities/links (0008/0009): FORCE ROW LEVEL SECURITY,
-- one `tenant_isolation` policy, `tenant_id UUID NOT NULL`, plus the same
-- `idx_<table>_tenant` index convention.

CREATE TABLE cross_tenant_link_backup (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,
  source_table  TEXT NOT NULL,             -- e.g. 'links' — the table the flagged row came from
  row_data      JSONB NOT NULL,            -- full original row (every column) of the flagged, deleted row
  backed_up_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE cross_tenant_link_backup ENABLE ROW LEVEL SECURITY;
ALTER TABLE cross_tenant_link_backup FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cross_tenant_link_backup
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_cross_tenant_link_backup_tenant ON cross_tenant_link_backup (tenant_id);
