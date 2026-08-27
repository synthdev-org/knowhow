-- identity/ owns exactly this schema (architecture rule 11 — one module, one
-- data owner). Adds the webhook_token credential (spec-webhook-connector.md
-- "Auth — the webhook token is an identity/ credential" — decision 1),
-- mirroring identity.api_key's shape/rules verbatim.

-- Webhook tokens for connectors/webhook/ (Phase 2). Many-rows-per-container
-- by construction (the unique key is key_hash, not container_id) — this is
-- what makes token rotation free: issue a new token, repoint the caller's
-- automation, revoke the old one once last_used_at goes quiet
-- (spec-webhook-connector.md "Token rotation" — decision 4). No access_level
-- column here, unlike identity.api_key — the resolved Principal.accessLevel
-- for this credential is a fixed 'public' floor stamped by
-- WebhookTokenResolver itself, never looked up from this table
-- (spec-webhook-connector.md "Auth" — decision 1). FK to tenancy.tenant is
-- valid because both identity.* and tenancy.tenant are pinned to the same
-- default pool (never db_target-routed — see identity.resolve_api_key's own
-- "resolution-time subtlety" note in 0001_identity_schema.sql, which applies
-- identically here).
CREATE TABLE identity.webhook_token (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenancy.tenant(id),
  key_hash      BYTEA NOT NULL UNIQUE,      -- strong hash (SHA-256) of the presented token; NEVER the token itself
  container_id  UUID NOT NULL,              -- the webhook_container this token feeds (application-
                                             -- level reference only; webhook_container is another
                                             -- module's data, so deliberately NOT a foreign key — rule 11)
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ                 -- touched on successful resolve (best-effort, async — never on the critical path)
);

-- Base-table RLS governs the MANAGEMENT path only (issue/list/revoke a given
-- tenant's own tokens, always under a known SET LOCAL app.tenant_id) — the
-- exact tenant_isolation template identity.api_key already reuses from
-- packages/tenancy/src/adapters/postgres/rls-template.ts, reused verbatim
-- again here (same policy name, same predicate). The RESOLUTION path (by
-- key_hash) does not go through this policy at all — see the SECURITY
-- DEFINER function below.
ALTER TABLE identity.webhook_token ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.webhook_token FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity.webhook_token
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Same tenant_id index rationale as 0002_api_key_tenant_id_index.sql applied
-- to identity.api_key: every MANAGEMENT-path statement (list/revoke) filters
-- on tenant_id, and so does the tenant_isolation policy's own predicate —
-- shipped alongside the table this time rather than as a follow-up migration,
-- now that the pattern is established.
CREATE INDEX idx_webhook_token_tenant ON identity.webhook_token (tenant_id);

-- Resolution-time bootstrapping subtlety (spec-identity.md "The
-- resolution-time subtlety"; see identity.resolve_api_key's identical
-- rationale in 0001_identity_schema.sql): resolving a credential is what
-- *yields* the tenant, so the by-hash lookup cannot presuppose app.tenant_id
-- is set and therefore cannot rely on the tenant_isolation policy above,
-- which fails closed (matches no rows) when app.tenant_id is unset. This
-- SECURITY DEFINER function is the reconciliation: it performs a single-row
-- equality lookup and returns only the matched principal fields, bypassing
-- RLS via function-owner privilege rather than via the caller's own row
-- access.
--
-- SECURITY: `SET search_path` is fixed explicitly inside the function body
-- (`identity, pg_catalog`) rather than left to inherit the caller's session
-- search_path — an unqualified SECURITY DEFINER function is a classic
-- Postgres search-path-hijack vector (a caller who can create objects
-- earlier in their own search_path could otherwise shadow an unqualified
-- reference inside the function and have it execute with the function
-- owner's privileges).
CREATE OR REPLACE FUNCTION identity.resolve_webhook_token(hash BYTEA)
RETURNS TABLE (
  tenant_id     UUID,
  container_id  UUID,
  status        TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = identity, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT w.tenant_id, w.container_id, w.status
    FROM identity.webhook_token w
    WHERE w.key_hash = hash;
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
-- traffic, is for the dedicated DB role already established by
-- 0001_identity_schema.sql (name TBD by ops, e.g. `identity_resolution`) to
-- additionally have EXACTLY:
--
--   GRANT EXECUTE ON FUNCTION identity.resolve_webhook_token(BYTEA) TO identity_resolution;
--   -- and NO direct SELECT/INSERT/UPDATE/DELETE on identity.webhook_token
--   -- for that role — it must be able to neither enumerate the store nor
--   -- read a row it does not already hold the exact token for
--   -- (spec-identity.md "RLS vs. resolution-before-tenant-context").
--
-- (`GRANT USAGE ON SCHEMA identity TO identity_resolution` is already covered
-- by 0001_identity_schema.sql's own grants block — schema-level USAGE is
-- granted once, not per migration.)
--
-- The tenant-scoped MANAGEMENT path (issue/list/revoke) is expected to run as
-- a different, broader-privileged role that DOES have ordinary
-- SELECT/INSERT/UPDATE on identity.webhook_token and is subject to the
-- tenant_isolation RLS policy above under a known SET LOCAL app.tenant_id.
