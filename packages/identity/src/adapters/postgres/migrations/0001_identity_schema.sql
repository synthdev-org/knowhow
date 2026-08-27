-- identity/ owns exactly this schema (architecture rule 11 — one module, one
-- data owner). Ships COMPLETE in Phase 1, including identity.wiki_ingress and
-- its resolve_wiki_ingress function, even though WikiRequestResolver (the
-- only consumer of the latter) is Phase 6 work — seam H (RESOLVED,
-- docs/plans/plan-seams.md): one data owner, no cross-phase schema
-- splitting; a present-but-unused table is harmless.
--
-- gen_random_uuid() is built into Postgres core since v13 — no pgcrypto
-- extension needed (Postgres is pinned to 16).

CREATE SCHEMA IF NOT EXISTS identity;

-- API keys for mcp-server/ (Phase 4). tenant_id is the credential's OWNED
-- tier+tenant binding (spec-identity.md decision 5 — access_level is a
-- per-credential property for this adapter, unlike the wiki adapter below).
-- FK to tenancy.tenant is valid because both identity.* and tenancy.tenant
-- are pinned to the same default pool (never db_target-routed — see the
-- resolution-time subtlety note below).
CREATE TABLE identity.api_key (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenancy.tenant(id),
  key_hash      BYTEA NOT NULL UNIQUE,      -- strong hash (SHA-256) of the presented token; NEVER the token itself
  access_level  TEXT NOT NULL CHECK (access_level IN ('public','internal','restricted','confidential')),
  subject       TEXT NOT NULL,              -- caller identifier (service/agent name)
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ                 -- touched on successful resolve (best-effort, async — never on the critical path)
);

-- Wiki ingress -> tenant mapping for wiki/adapters/http (Phase 6). No
-- access_level column here — the wiki's fixed per-tenant tier lives in
-- wiki.tenant_config, supplied by the transport at the edge, never looked up
-- by identity/ (architecture rule 11 — identity/ must not read wiki/'s
-- schema).
CREATE TABLE identity.wiki_ingress (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenancy.tenant(id),
  ingress_key   TEXT NOT NULL UNIQUE,       -- subdomain / path-prefix routing identifier
  secret_hash   BYTEA,                       -- NULL = ungated public wiki; else validated against a presented shared secret on resolve
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ
);

-- Base-table RLS governs the MANAGEMENT path only (issue/list/rotate/revoke
-- a given tenant's own credentials, always under a known SET LOCAL
-- app.tenant_id) — the exact tenant_isolation template
-- packages/tenancy/src/adapters/postgres/rls-template.ts defines and
-- packages/tenancy's own integration suite proves, reused verbatim here
-- (same policy name, same predicate) per docs/plans/plan-phase-1.md
-- "6. identity/". The RESOLUTION path (by key_hash / ingress_key) does not
-- go through this policy at all — see the SECURITY DEFINER functions below.
ALTER TABLE identity.api_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.api_key FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity.api_key
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

ALTER TABLE identity.wiki_ingress ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.wiki_ingress FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity.wiki_ingress
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Resolution-time bootstrapping subtlety (spec-identity.md "The
-- resolution-time subtlety"): resolving a credential is what *yields* the
-- tenant, so the by-hash/by-key lookup cannot presuppose app.tenant_id is
-- set (it is unset by definition on this path) and therefore cannot rely on
-- the tenant_isolation policy above, which fails closed (matches no rows)
-- when app.tenant_id is unset. These SECURITY DEFINER functions are the
-- reconciliation: they perform a single-row equality lookup and return only
-- the matched principal fields, bypassing RLS via function-owner privilege
-- rather than via the caller's own row access.
--
-- SECURITY: `SET search_path` is fixed explicitly inside each function body
-- (`identity, pg_catalog`) rather than left to inherit the caller's session
-- search_path — an unqualified SECURITY DEFINER function is a classic
-- Postgres search-path-hijack vector (a caller who can create objects
-- earlier in their own search_path could otherwise shadow an unqualified
-- reference inside the function and have it execute with the function
-- owner's privileges).
CREATE OR REPLACE FUNCTION identity.resolve_api_key(hash BYTEA)
RETURNS TABLE (
  tenant_id     UUID,
  access_level  TEXT,
  subject       TEXT,
  status        TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = identity, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT a.tenant_id, a.access_level, a.subject, a.status
    FROM identity.api_key a
    WHERE a.key_hash = hash;
END;
$$;

CREATE OR REPLACE FUNCTION identity.resolve_wiki_ingress(key TEXT)
RETURNS TABLE (
  tenant_id     UUID,
  secret_hash   BYTEA,
  status        TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = identity, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT w.tenant_id, w.secret_hash, w.status
    FROM identity.wiki_ingress w
    WHERE w.ingress_key = key;
END;
$$;

-- REQUIRED GRANTS FOR REAL DEPLOYMENT — NOT APPLIED BY THIS MIGRATION.
--
-- This migration runs as the same single (superuser, in the local
-- compose/CI environment — see packages/tenancy's rls-isolation.integration
-- test comment) role used everywhere else in this repo's Phase 0/1
-- bootstrap, so there is no separate least-privilege "resolution" role to
-- grant to yet, and this migration cannot safely GRANT to a role name that
-- may not exist in every environment it runs against. What a real deployment
-- still needs, before this schema is exposed to untrusted resolution
-- traffic, is a dedicated DB role (name TBD by ops, e.g.
-- `identity_resolution`) with EXACTLY:
--
--   GRANT USAGE ON SCHEMA identity TO identity_resolution;
--   GRANT EXECUTE ON FUNCTION identity.resolve_api_key(BYTEA) TO identity_resolution;
--   GRANT EXECUTE ON FUNCTION identity.resolve_wiki_ingress(TEXT) TO identity_resolution;
--   -- and NO direct SELECT/INSERT/UPDATE/DELETE on identity.api_key or
--   -- identity.wiki_ingress for that role — it must be able to neither
--   -- enumerate the store nor read a row it does not already hold the
--   -- exact secret/key for (spec-identity.md "RLS vs.
--   -- resolution-before-tenant-context").
--
-- The tenant-scoped MANAGEMENT path (issue/list/rotate/revoke) is expected
-- to run as a different, broader-privileged role that DOES have ordinary
-- SELECT/INSERT/UPDATE on the base tables and is subject to the
-- tenant_isolation RLS policy above under a known SET LOCAL app.tenant_id.
