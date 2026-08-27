-- licensing/ owns exactly this table (architecture rule 11 — one module,
-- one data owner) for MANAGED mode's per-tenant entitlement state
-- (spec-licensing.md Decision 4, Schema section). `0001_*.sql` (a different
-- engineer's file) already runs `CREATE SCHEMA IF NOT EXISTS licensing` —
-- this migration does not repeat that statement, only `IF NOT EXISTS` on the
-- table, for the exact same cross-suite-fixture-ordering reason
-- packages/tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql's
-- own header comment documents (an integration suite may apply this file
-- against a Postgres instance where another suite's untracked stand-in
-- already created the shape).
--
-- MIGRATION-ORDER NOTE: `tenant_id UUID ... REFERENCES tenancy.tenant(id)`
-- below is a real schema dependency on `tenancy.tenant` existing first, even
-- though `licensing/` has ZERO package.json/code dependency on
-- `@knowhow/tenancy` (spec-licensing.md Decision 4: "the module is a true
-- leaf, depending on nothing in either mode"). apps/server's migration
-- runner derives application order from tools/module-graph.json via
-- topological sort (bootstrap/migration-order.ts) — that file's own
-- `"licensing": ["tenancy"]` entry exists SOLELY to guarantee this migration
-- runs after tenancy's, mirroring the same real-world situation
-- `identity.api_key`'s FK to `tenancy.tenant` already produces for
-- `identity/`. It is not a claim that `licensing/`'s CODE imports
-- `@knowhow/tenancy` (it does not, and dependency-cruiser's boundary lint
-- still passes with zero such imports — an unused graph edge is not a
-- violation, only an undeclared one is).
--
-- `not_valid_since`/`not_valid_reason` both NULL is the "no row" case's
-- in-row equivalent — in practice this table only ever holds a row once a
-- tenant becomes not-valid at least once (Decision 4's "no row = valid"
-- asymmetric default means a currently-valid tenant that has never lapsed
-- has no row at all), but the columns are nullable rather than NOT NULL so
-- a future "record valid state explicitly" write path is not precluded by
-- this migration.

CREATE TABLE IF NOT EXISTS licensing.tenant_state (
  tenant_id               UUID PRIMARY KEY REFERENCES tenancy.tenant(id),
  not_valid_since          TIMESTAMPTZ,
  not_valid_reason         TEXT CHECK (not_valid_reason IN
                              ('subscription_lapsed', 'suspended', 'trial_expired')),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Same copy-once template packages/tenancy/src/adapters/postgres/rls-template.ts
-- defines (`FORCE ROW LEVEL SECURITY` — not optional: Postgres exempts the
-- table owner from RLS by default, so an unforced policy silently does
-- nothing when the application's own DB role owns the table). Reproduced
-- literally here rather than generated via that helper because licensing/ is
-- a deliberate "true leaf" module (zero workspace deps) and migration SQL
-- files cannot import TypeScript regardless — every tenant-owning module's
-- migration reproduces this DDL literally, the helper only exists to make
-- hand-authoring it consistent, not to be executed at migration time.
ALTER TABLE licensing.tenant_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE licensing.tenant_state FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON licensing.tenant_state
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Cross-tenant reconciliation read (NEW beyond spec-licensing.md's literal
-- schema block — docs/plans/plan-deliver-licensing.md §8.7): `TenantStateAuditor`
-- must see across ALL tenants at once, which the RLS policy above
-- deliberately prevents for any normal query, so a SECURITY DEFINER function
-- is the reconciliation — same pattern identity.resolve_api_key already
-- establishes in this repo (migrations/0001_identity_schema.sql), for the
-- same reason: a legitimate cross-tenant read that isn't itself a
-- tenant-scoped request, bypassing RLS via function-owner privilege rather
-- than via the caller's own row access.
--
-- SECURITY: `SET search_path` is fixed explicitly (`licensing, pg_catalog`)
-- rather than left to inherit the caller's session search_path — an
-- unqualified SECURITY DEFINER function is a classic Postgres
-- search-path-hijack vector (a caller who can create objects earlier in
-- their own search_path could otherwise shadow an unqualified reference
-- inside the function and have it execute with the function owner's
-- privileges).
CREATE OR REPLACE FUNCTION licensing.tenant_ids_with_state(ids UUID[])
RETURNS TABLE (tenant_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = licensing, pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT t.tenant_id FROM licensing.tenant_state t WHERE t.tenant_id = ANY(ids);
END;
$$;
