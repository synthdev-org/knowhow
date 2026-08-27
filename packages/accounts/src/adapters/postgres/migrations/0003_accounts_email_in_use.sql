-- accounts.email_in_use — cross-tenant "is this email registered anywhere?"
-- boolean for RegisterAccount's duplicate-email pre-check (before any tenant
-- is provisioned, so a taken email can't burn the companyKey).
--
-- SECURITY DEFINER for the same reason as 0001's resolve_* functions:
-- `accounts.user.email` is globally unique ACROSS tenants, but the adapters
-- run under the FORCE'd tenant_isolation RLS policy (and at registration time
-- `app.tenant_id` isn't even set — it would fail closed), so a plain SELECT
-- cannot answer the cross-tenant question. Same restricted
-- `SET search_path = accounts, pg_catalog` (search-path-hijack guard), same
-- `p_*` parameter naming (plpgsql #variable_conflict), and the same
-- deliberately-narrow return: a boolean only, never the user row — strictly
-- less than resolve_user_by_email already exposes for the exact-email holder.
--
-- REQUIRED GRANTS FOR REAL DEPLOYMENT (see 0001's note — not applied here):
--   GRANT EXECUTE ON FUNCTION accounts.email_in_use(accounts.citext) TO accounts_resolution;

CREATE OR REPLACE FUNCTION accounts.email_in_use(p_email accounts.citext)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1
    FROM accounts.user u
    WHERE u.email = p_email
  );
END;
$$;
