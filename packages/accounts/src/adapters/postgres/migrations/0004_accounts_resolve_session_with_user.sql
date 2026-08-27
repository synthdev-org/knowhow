-- accounts.resolve_session_with_user — single-round-trip session resolution
-- for ResolveSession, which runs on EVERY authenticated management request.
-- 0001's resolve_session_by_token returned only the session, forcing a second
-- tenant-scoped lookup (connection checkout + BEGIN + SET LOCAL + SELECT +
-- COMMIT) just to read the owning user's role/status; this joins accounts.user
-- in the same SECURITY DEFINER call instead. resolve_session_by_token is kept
-- as-is — this is a sibling, not a replacement.
--
-- Same shape/rules as 0001's resolvers: SECURITY DEFINER (no tenant context
-- exists yet — the lookup is what YIELDS the tenant), restricted
-- `SET search_path = accounts, pg_catalog` (search-path-hijack guard), `p_*`
-- parameter naming (plpgsql #variable_conflict), single-row-by-exact-token
-- lookup only. Returns the user's email/role/status alongside the session —
-- never password_hash.
--
-- REQUIRED GRANTS FOR REAL DEPLOYMENT (see 0001's note — not applied here):
--   GRANT EXECUTE ON FUNCTION accounts.resolve_session_with_user(BYTEA) TO accounts_resolution;

CREATE OR REPLACE FUNCTION accounts.resolve_session_with_user(p_token_hash BYTEA)
RETURNS TABLE (
  id           UUID,
  user_id      UUID,
  tenant_id    UUID,
  token_hash   BYTEA,
  created_at   TIMESTAMPTZ,
  expires_at   TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  user_email   accounts.citext,
  user_role    TEXT,
  user_status  TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT s.id, s.user_id, s.tenant_id, s.token_hash, s.created_at, s.expires_at, s.revoked_at,
           u.email, u.role, u.status
    FROM accounts.session s
    JOIN accounts.user u ON u.id = s.user_id
    WHERE s.token_hash = p_token_hash;
END;
$$;
