-- indexing/ owns this table (architecture rule 11 — "For every table/
-- collection exactly one module issues writes and raw reads"). Reproduced
-- from docs/specs/spec-indexing.md's "Data model" (core tables) and
-- docs/plans/plan-phase-2.md's "MVP schema, table by table" — this phase
-- ships exactly documents/chunks/embeddings/fact_context, nothing else.
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY — same
-- ENABLE/FORCE shape and the same `tenant_isolation` policy name
-- (packages/tenancy/src/adapters/postgres/rls-template.ts's
-- `tenantIsolationRlsDdl()` / `TENANT_ISOLATION_POLICY_NAME`). Migration
-- files are plain SQL (apps/server/src/bootstrap/migrate.ts just reads and
-- executes the file text), so this cannot literally `import` that TypeScript
-- helper at apply time; instead the DDL below is kept byte-for-byte
-- identical to what `tenantIsolationRlsDdl("documents")` produces, and
-- ./rls-ddl.test.ts asserts that equality directly against the exported
-- helper — same convention llm-usage/ and identity/ already established.
--
-- JUDGMENT CALL (plan-phase-2.md "Insert-side enforcement" — applies
-- identically to chunks/embeddings/fact_context below, documented once
-- here): no explicit `WITH CHECK` clause is added, even though the plan
-- flags it as worth considering. Adding one would rewrite the `CREATE
-- POLICY` statement's text and break the byte-for-byte match with tenancy's
-- canonical template the unit test above enforces — and it would be
-- redundant: Postgres already applies the `USING` expression as the
-- implicit `WITH CHECK` for INSERT/UPDATE when `WITH CHECK` is omitted,
-- which the mandatory insert-side integration test (adapters/postgres's
-- integration suite) proves empirically against real Postgres rather than
-- leaving it as an inference.

CREATE TABLE documents (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,           -- server-injected, never caller-supplied (spec-tenancy.md)
  source      TEXT NOT NULL,
  source_id   TEXT NOT NULL,           -- OPAQUE to indexing; may be instance-qualified (spec-connectors.md)
  source_url  TEXT,
  title       TEXT,
  content     TEXT NOT NULL,
  metadata    JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, source, source_id)  -- the upsert key IndexDocument writes on
);

ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON documents
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

ALTER TABLE documents
  ADD COLUMN fts tsvector
  GENERATED ALWAYS AS (to_tsvector('english', coalesce(title, '') || ' ' || content)) STORED;

CREATE INDEX idx_documents_fts     ON documents USING GIN (fts);
CREATE INDEX idx_documents_source  ON documents (tenant_id, source, source_id);
CREATE INDEX idx_documents_updated ON documents (tenant_id, updated_at DESC);
