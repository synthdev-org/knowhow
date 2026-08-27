-- connectors/runtime/ owns this table (architecture rule 11 — one module,
-- one data owner). Per docs/specs/spec-manage-confluence-index.md Decision 2
-- and docs/plans/plan-manage-confluence-index.md's WP2, which corrects two
-- gaps in the PRD's own illustrative DDL: `space_key`/`title` are nullable
-- here, not `NOT NULL` (plan Assumption A1) — `SourceDocument.title` is
-- itself typed `string | null` (packages/connectors/runtime/src/domain/
-- spi.ts), so a `NOT NULL` title column would reject a legitimately
-- titleless page.
--
-- One row per `(tenant_id, source, source_id)` — the SAME identity
-- `documents` (indexing-owned) upserts on, not a `container_key`-qualified
-- key, so a page covered by more than one configured container still
-- collapses to exactly one row (whichever container attempted it most
-- recently wins) — spec-manage-confluence-index.md R4's dedup requirement
-- falls out of this schema directly. Written on EVERY delivery attempt
-- `connectors/runtime/app/sync-container.ts` makes for a Confluence
-- document, success or failure — never for any other source (this table's
-- writer is gated `source === "confluence"`; the column shape itself stays
-- source-agnostic per plan Assumption A2, so a later source adopting the
-- same tracking needs no migration).
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY — same
-- ENABLE/FORCE shape and the same `tenant_isolation` policy name
-- (packages/tenancy/src/adapters/postgres/rls-template.ts's
-- `tenantIsolationRlsDdl()`/`TENANT_ISOLATION_POLICY_NAME`), matching
-- 0001_create_connector_sync_state.sql's own convention verbatim. Migration
-- files are plain SQL (the migration runner just reads and executes the
-- file text — apps/server/src/bootstrap/migrate.ts), so this cannot
-- literally `import` that TypeScript helper at apply time; instead the DDL
-- below is kept byte-for-byte identical to what
-- `tenantIsolationRlsDdl("connector_document_status")` produces, and
-- rls-ddl.test.ts asserts that equality directly against the exported
-- helper so any future drift between the two copies fails a unit test
-- rather than going unnoticed.
--
-- `FORCE` is required, not optional — Postgres exempts the table owner from
-- RLS by default, so an unforced policy silently does nothing when the
-- application's own DB role owns the table (the common case, and the schema
-- lint's whole reason to exist: `pnpm run lint:schema` asserts every
-- tenant_id table has FORCE RLS).

CREATE TABLE connector_document_status (
  tenant_id         UUID NOT NULL,   -- +RLS, same pattern as connector_sync_state
  source            TEXT NOT NULL,
  source_id         TEXT NOT NULL,   -- instance-qualified; the same identity documents.source_id upserts on
  container_key     TEXT NOT NULL,   -- most recent container that attempted this document
  space_key         TEXT,            -- nullable (Assumption A1) — populated from the page's own space
  title             TEXT,            -- nullable (Assumption A1) — refreshed on every attempt, not just successes
  last_attempted_at TIMESTAMPTZ NOT NULL,
  last_success_at   TIMESTAMPTZ,
  last_error        TEXT,
  PRIMARY KEY (tenant_id, source, source_id)
);

ALTER TABLE connector_document_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_document_status FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON connector_document_status
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Backs `ListDocumentStatus`'s cursor-paginated `(last_attempted_at,
-- source_id) DESC` keyset scan (docs/plans/plan-manage-confluence-index.md
-- WP2/WP3) — same rationale as connector_sync_state's own per-tenant index.
CREATE INDEX idx_connector_document_status_tenant_source
  ON connector_document_status (tenant_id, source, last_attempted_at DESC, source_id DESC);
