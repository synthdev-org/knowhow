-- docs/specs/spec-sso.md "Data ownership and schema" (Unit 3) +
-- docs/plans/plan-sso-delivery.md Phase 4. Adds the two tables the OIDC
-- login flow itself needs (accounts.oidc_identity, accounts.oidc_identity's
-- sibling accounts.oidc_login_attempt — the latter is this plan's own
-- addition, see plan-sso-delivery.md "Assumptions"), makes
-- accounts.user.password_hash nullable (R14 — a JIT-provisioned SSO user has
-- none), and adds the three SECURITY DEFINER bootstrapping resolvers R7/R8/
-- R10 need (no tenant context exists yet at the point each is called).
--
-- accounts.oidc_login_attempt mirrors two existing shapes rather than one
-- (plan-sso-delivery.md Assumptions): the hashed-lookup-key +
-- SECURITY DEFINER-resolver mechanics of accounts.password_reset, and the
-- nullable-timestamp single-use-marker idiom accounts.session.revoked_at
-- already establishes (consumed_at, not a status enum). Reachable from a
-- fully unauthenticated POST /sso/start, so it is also the one accounts/
-- table with a dedicated periodic purge sweep (adapters/scheduler/
-- oidc-login-attempt-purge-scheduler.ts) rather than the no-cleanup posture
-- password_reset/invitation otherwise have.

ALTER TABLE accounts.user ALTER COLUMN password_hash DROP NOT NULL;

CREATE TABLE accounts.oidc_identity (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenancy.tenant(id),
  user_id     UUID NOT NULL REFERENCES accounts.user(id) ON DELETE CASCADE,
  subject     TEXT NOT NULL,        -- the IdP's `sub` claim
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, subject)
);
ALTER TABLE accounts.oidc_identity ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.oidc_identity FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.oidc_identity
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- state_hash is the lookup key (mirrors password_reset.token_hash); the
-- tenant is already resolved by the time StartOidcLogin inserts a row (via
-- the domain-match lookup below), so this table's INSERT/markConsumed go
-- through the ordinary RLS-scoped management path
-- (adapters/postgres/tenant-scoped.ts's withManagementConnection) exactly
-- like password_reset's own insert/markUsed — only the by-state-hash READ at
-- callback time is a genuine bootstrapping lookup (no tenant context yet,
-- since the raw `state` query param is all the callback carries).
CREATE TABLE accounts.oidc_login_attempt (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenancy.tenant(id),
  state_hash    BYTEA NOT NULL UNIQUE,
  pkce_verifier TEXT NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  consumed_at   TIMESTAMPTZ,          -- mirrors accounts.session.revoked_at's nullable single-use marker
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounts.oidc_login_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.oidc_login_attempt FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.oidc_login_attempt
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Same shape/rules as 0001's resolvers (see that file's own header comment):
-- SECURITY DEFINER, restricted `SET search_path = accounts, pg_catalog`
-- (search-path-hijack guard), `p_*` parameter naming (plpgsql
-- #variable_conflict), single-row lookup only.

-- R7 — genuinely tenant-context-free (an email's domain is all
-- ResolveLoginMethod has before any tenant is known). Returns at most one
-- row regardless of status; the app layer (ResolveLoginMethod) decides
-- 'password' vs 'sso' from `status`, same "decide in application code, not
-- SQL" split R10's domain-match gate already uses.
CREATE OR REPLACE FUNCTION accounts.resolve_oidc_config_by_domain(p_domain accounts.citext)
RETURNS TABLE (
  id                          UUID,
  tenant_id                   UUID,
  issuer                      TEXT,
  client_id                   TEXT,
  allowed_email_domain        accounts.citext,
  sso_enforced                BOOLEAN,
  has_been_used_successfully  BOOLEAN,
  status                      TEXT,
  created_at                  TIMESTAMPTZ,
  updated_at                  TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT c.id, c.tenant_id, c.issuer, c.client_id, c.allowed_email_domain, c.sso_enforced,
           c.has_been_used_successfully, c.status, c.created_at, c.updated_at
    FROM accounts.oidc_config c
    WHERE c.allowed_email_domain = p_domain
    LIMIT 1;
END;
$$;

-- R10's "existing identity authenticates directly" branch. Scoped to a known
-- tenant_id (carried through `state` from StartOidcLogin, R8) rather than
-- genuinely tenant-context-free — the caller still has no authenticated
-- session at callback time, so RLS on the base table would still fail
-- closed without this.
CREATE OR REPLACE FUNCTION accounts.resolve_oidc_identity_by_subject(p_tenant_id UUID, p_subject TEXT)
RETURNS TABLE (
  id          UUID,
  tenant_id   UUID,
  user_id     UUID,
  subject     TEXT,
  created_at  TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT i.id, i.tenant_id, i.user_id, i.subject, i.created_at
    FROM accounts.oidc_identity i
    WHERE i.tenant_id = p_tenant_id AND i.subject = p_subject;
END;
$$;

-- R8's callback-time half — the raw `state` query param is all
-- CompleteOidcLogin has before it knows which tenant's flow this is, so this
-- one (like resolve_oidc_config_by_domain above) is genuinely
-- tenant-context-free.
CREATE OR REPLACE FUNCTION accounts.resolve_oidc_login_attempt(p_state_hash BYTEA)
RETURNS TABLE (
  id             UUID,
  tenant_id      UUID,
  state_hash     BYTEA,
  pkce_verifier  TEXT,
  expires_at     TIMESTAMPTZ,
  consumed_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT a.id, a.tenant_id, a.state_hash, a.pkce_verifier, a.expires_at, a.consumed_at, a.created_at
    FROM accounts.oidc_login_attempt a
    WHERE a.state_hash = p_state_hash;
END;
$$;

-- REQUIRED GRANTS FOR REAL DEPLOYMENT — NOT APPLIED BY THIS MIGRATION (see
-- 0001's identical note):
--   GRANT EXECUTE ON FUNCTION accounts.resolve_oidc_config_by_domain(accounts.citext) TO accounts_resolution;
--   GRANT EXECUTE ON FUNCTION accounts.resolve_oidc_identity_by_subject(UUID, TEXT) TO accounts_resolution;
--   GRANT EXECUTE ON FUNCTION accounts.resolve_oidc_login_attempt(BYTEA) TO accounts_resolution;
