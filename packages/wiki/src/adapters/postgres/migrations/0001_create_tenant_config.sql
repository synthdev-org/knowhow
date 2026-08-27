-- wiki/ owns this schema exclusively (architecture rule 11 — one module,
-- one data owner). `wiki.tenant_config` supersedes the retired
-- `wiki.tenant` design: spec-tenancy.md makes tenancy/'s `tenancy.tenant`
-- the canonical, system-wide owner of tenant identity; this table holds
-- only wiki/'s OWN per-tenant config (docs/specs/spec-wiki.md "Data model").
--
-- tenant_id is an APPLICATION-LEVEL reference to tenancy.tenant.id, NOT a
-- DB foreign key — deliberate, not an oversight: a tenant's wiki data and
-- its tenancy.tenant row are not guaranteed to share a Postgres instance
-- once that tenant's db_target is set (spec-tenancy.md's escape hatch), and
-- an FK across two potentially-different instances is not expressible even
-- if it were desired. This is also why `pg_dump --schema=wiki` is the whole
-- extraction migration if wiki/ is ever pulled into its own service
-- (spec-wiki.md "Data model"): no FK ever reaches outside this schema.
--
-- tenant_id doubles as the primary key: exactly one config row per tenant
-- (spec-wiki.md: "the fixed tier that tenant's wiki generates/queries at").
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY — same
-- ENABLE/FORCE shape and the same `tenant_isolation` policy name
-- (packages/tenancy/src/adapters/postgres/rls-template.ts's
-- `tenantIsolationRlsDdl()` / `TENANT_ISOLATION_POLICY_NAME`). Migration
-- files are plain SQL (apps/server/src/bootstrap/migrate.ts just reads and
-- executes the file text), so this cannot literally `import` that
-- TypeScript helper at apply time; instead the DDL below is kept
-- byte-for-byte identical to what `tenantIsolationRlsDdl("wiki.tenant_config")`
-- produces, and ../rls-ddl.test.ts asserts that equality directly against
-- the exported helper — same convention llm-usage/, indexing/, and
-- identity/ already established for their own tenant-scoped tables.
--
-- gen_random_uuid() is built into Postgres core since v13 — no pgcrypto
-- extension needed (Postgres is pinned to 16).

CREATE SCHEMA IF NOT EXISTS wiki;

CREATE TABLE wiki.tenant_config (
  tenant_id     UUID PRIMARY KEY,     -- application-level reference to tenancy.tenant.id — see header comment
  access_level  TEXT NOT NULL DEFAULT 'internal'
                CHECK (access_level IN ('public', 'internal', 'restricted', 'confidential')),
  status        TEXT NOT NULL DEFAULT 'go-live-pending'
                CHECK (status IN ('active', 'go-live-pending')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE wiki.tenant_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki.tenant_config FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wiki.tenant_config
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
