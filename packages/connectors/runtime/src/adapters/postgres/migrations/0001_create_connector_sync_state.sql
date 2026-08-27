-- connectors/runtime/ owns this table (architecture rule 11 — one module,
-- one data owner). Reproduced verbatim from docs/plans/plan-phase-3.md
-- ("connector_sync_state schema + RLS") and spec-connectors.md's
-- "Sync-state schema". No other module reads or writes this table;
-- connectors themselves are stateless and see cursors only via
-- FetchRequest/FetchResponse (spec-modules.md, "Data ownership").
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY — same
-- ENABLE/FORCE shape and the same `tenant_isolation` policy name
-- (packages/tenancy/src/adapters/postgres/rls-template.ts's
-- `tenantIsolationRlsDdl()`/`TENANT_ISOLATION_POLICY_NAME`). Migration files
-- are plain SQL (the migration runner just reads and executes the file text
-- — apps/server/src/bootstrap/migrate.ts), so this cannot literally `import`
-- that TypeScript helper at apply time; instead the DDL below is kept
-- byte-for-byte identical to what `tenantIsolationRlsDdl("connector_sync_state")`
-- produces, and rls-ddl.test.ts asserts that equality directly against the
-- exported helper so any future drift between the two copies fails a unit
-- test rather than going unnoticed.
--
-- `FORCE` is required, not optional — Postgres exempts the table owner from
-- RLS by default, so an unforced policy silently does nothing when the
-- application's own DB role owns the table (the common case, and the schema
-- lint's whole reason to exist: `pnpm run lint:schema` asserts every
-- tenant_id table has FORCE RLS).

CREATE TABLE connector_sync_state (
  tenant_id            UUID NOT NULL,   -- +RLS, same pattern as indexing's/llm-usage's tables
  connector_instance   TEXT NOT NULL,   -- config-declared instance key
  container_key        TEXT NOT NULL,
  cursor               TEXT,            -- opaque, connector-defined; NULL = never synced
  last_incremental_at  TIMESTAMPTZ,
  last_sweep_at        TIMESTAMPTZ,
  last_error           TEXT,
  consecutive_failures INT NOT NULL DEFAULT 0,
  quarantined          BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, connector_instance, container_key)
);

ALTER TABLE connector_sync_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_sync_state FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON connector_sync_state
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_connector_sync_state_instance ON connector_sync_state (tenant_id, connector_instance);
