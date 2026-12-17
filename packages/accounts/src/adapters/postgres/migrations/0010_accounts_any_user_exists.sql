-- accounts.any_user_exists — cross-tenant "has this install been claimed?"
-- boolean (docs/plans/plan-first-run.md Phase 1). "Claimed" means any
-- accounts.user row exists, in any tenant and any status.
--
-- Same shape and reasons as 0003's accounts.email_in_use: SECURITY DEFINER
-- because the adapters run under FORCE'd tenant_isolation RLS and no
-- `app.tenant_id` exists at claim time; restricted search_path
-- (search-path-hijack guard); a boolean only, never a row. Like email_in_use
-- it sees every row only if its owner is a superuser or has BYPASSRLS (true
-- for the compose user).
--
-- REQUIRED GRANTS FOR REAL DEPLOYMENT (see 0001's note — not applied here).
-- Grant it to accounts_resolution AND to the role that runs insertFirstAdmin:
--   GRANT EXECUTE ON FUNCTION accounts.any_user_exists() TO accounts_resolution;

CREATE OR REPLACE FUNCTION accounts.any_user_exists()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN EXISTS (SELECT 1 FROM accounts.user);
END;
$$;
