-- identity/ owns exactly this schema (architecture rule 11 — one module,
-- one data owner). Adds the oauth_client registration table
-- (spec-oidc-machine-credentials.md, docs/plans/plan-oidc-machine-
-- credentials.md Phase 1), mirroring identity.api_key/identity.webhook_token's
-- SECURITY DEFINER resolution-path shape.

CREATE TABLE identity.oauth_client (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                 UUID NOT NULL REFERENCES tenancy.tenant(id),
  issuer                    TEXT NOT NULL,
  client_id                 TEXT NOT NULL,
  access_level              TEXT NOT NULL CHECK (access_level IN ('public','internal','restricted','confidential')),
  status                    TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  -- Operational-visibility columns (plan Assumptions — a plan-review
  -- finding, not a PRD Must-priority requirement): best-effort, updated
  -- async from OAuthResolver.resolve()'s verification-failure branch only,
  -- never on the critical resolve path. NULL means "no verification
  -- failure recorded since registration or since the last successful
  -- resolve" — deliberately not cleared on success, so admins can see both
  -- "still failing" and "last failed at T, may now be fixed" without a
  -- second column.
  last_verification_error    TEXT,
  last_verification_error_at TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (issuer, client_id)
);

ALTER TABLE identity.oauth_client ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.oauth_client FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity.oauth_client
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_oauth_client_tenant ON identity.oauth_client (tenant_id);

-- Resolution-time bootstrapping subtlety — identical rationale to
-- identity.resolve_webhook_token (0003_webhook_token.sql): the by-(issuer,
-- client_id) lookup is what YIELDS the tenant, so it cannot presuppose
-- app.tenant_id is set and cannot rely on the tenant_isolation policy
-- above. SECURITY DEFINER with an explicit `SET search_path` (Postgres
-- search-path-hijack mitigation, same as resolve_webhook_token).
--
-- DEVIATION FROM THE PLAN'S LITERAL SQL, DOCUMENTED HERE: the plan's own
-- text for this function's RETURNS TABLE lists only (tenant_id,
-- access_level, status) — mirroring resolve_api_key/resolve_webhook_token's
-- minimal-columns convention. But OAuthResolver.resolve()'s own pseudocode
-- (plan Phase 1) calls `this.clientStore.recordVerificationFailure(record.id,
-- ...)`, which requires the row's `id` to be part of what this function
-- returns — the plan's literal 3-column shape cannot satisfy that call at
-- all. `id`/`created_at`/`updated_at` are added here (beyond the plan's
-- literal text) so PgOAuthClientStore can build a fully-populated
-- OAuthClientRecord from a single round trip, matching the
-- OAuthClientStore.findByIssuerAndClientId port's declared return type
-- exactly. None of the three added columns are more sensitive than
-- tenant_id/access_level/status, already returned by the plan's own
-- version — no new anti-enumeration exposure.
CREATE OR REPLACE FUNCTION identity.resolve_oauth_client(p_issuer TEXT, p_client_id TEXT)
RETURNS TABLE (id UUID, tenant_id UUID, access_level TEXT, status TEXT, created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = identity, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT o.id, o.tenant_id, o.access_level, o.status, o.created_at, o.updated_at
    FROM identity.oauth_client o
    WHERE o.issuer = p_issuer AND o.client_id = p_client_id;
END;
$$;

-- REQUIRED GRANTS FOR REAL DEPLOYMENT — NOT APPLIED BY THIS MIGRATION, same
-- pattern as 0003_webhook_token.sql's own grants block. Phase 1's
-- Acceptance criterion closes the gap that this comment-only pattern left
-- unapplied in every real environment (see infra/ansible/roles/knowhow/
-- tasks/main.yml's new "Grant identity_resolution EXECUTE, never SELECT"
-- task, which applies this grant AND the equivalent already-written-but-
-- unapplied grants for identity.api_key/identity.webhook_token on every
-- deploy):
--
--   GRANT EXECUTE ON FUNCTION identity.resolve_oauth_client(TEXT, TEXT) TO identity_resolution;
--   -- and NO direct SELECT/INSERT/UPDATE/DELETE on identity.oauth_client
--   -- for that role.
--
-- The tenant-scoped MANAGEMENT path (register/list/revoke) is expected to
-- run as a different, broader-privileged role that DOES have ordinary
-- SELECT/INSERT/UPDATE on identity.oauth_client and is subject to the
-- tenant_isolation RLS policy above under a known SET LOCAL app.tenant_id
-- — this includes the resolve-path's own best-effort
-- recordVerificationFailure UPDATE (OAuthClientStore, PgOAuthClientStore),
-- which is NOT routed through the SECURITY DEFINER function above (it is a
-- plain UPDATE, best-effort, never on the resolve critical path — see
-- OAuthResolver's fire-and-forget .catch() treatment) and therefore relies
-- on whichever connection/role apps/server's composition root wires this
-- adapter to already having write access to this one column pair, same as
-- every other tenant-scoped write in this module.
