-- docs/plans/plan-fix-tenant-sso.md Phase 2 (D5, D6): bind the SSO callback to
-- the browser that started it and the ID token to the attempt. Both columns are
-- nullable so the previous image keeps inserting; the new image rejects a row
-- without them.

ALTER TABLE accounts.oidc_login_attempt ADD COLUMN nonce TEXT;
ALTER TABLE accounts.oidc_login_attempt ADD COLUMN browser_binding_hash BYTEA;

-- A new name rather than a changed return type, so accounts.resolve_oidc_login_attempt
-- (0006) stays for rollback.
CREATE OR REPLACE FUNCTION accounts.resolve_oidc_login_attempt_bound(p_state_hash BYTEA)
RETURNS TABLE (
  id                    UUID,
  tenant_id             UUID,
  state_hash            BYTEA,
  pkce_verifier         TEXT,
  nonce                 TEXT,
  browser_binding_hash  BYTEA,
  expires_at            TIMESTAMPTZ,
  consumed_at           TIMESTAMPTZ,
  created_at            TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT a.id, a.tenant_id, a.state_hash, a.pkce_verifier, a.nonce, a.browser_binding_hash,
           a.expires_at, a.consumed_at, a.created_at
    FROM accounts.oidc_login_attempt a
    WHERE a.state_hash = p_state_hash;
END;
$$;

-- REQUIRED GRANT FOR REAL DEPLOYMENT, NOT APPLIED BY THIS MIGRATION (see 0001's
-- identical note):
--   GRANT EXECUTE ON FUNCTION accounts.resolve_oidc_login_attempt_bound(BYTEA) TO accounts_resolution;
