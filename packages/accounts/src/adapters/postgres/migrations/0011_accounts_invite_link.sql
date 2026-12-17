-- accounts.invite_link — ONE shareable invite link per organisation
-- (docs/plans/plan-first-run.md Phase 3, Q1/Q9/Q12). `tenant_id` is the
-- primary key, so a replace is an upsert on the same row. Only the token's
-- hash is stored (shown once, never read back). `allowed_email_domain` is the
-- domain a password joiner's email must be in (NULL while SSO is configured).
--
-- accounts.user.joined_by_link (Q11): set on a user created through the link,
-- whose email is unverified. The first SSO link of such a user clears the
-- password and revokes its sessions, then the flag.
--
-- Additive only: the previous image ignores the table and the column.

ALTER TABLE accounts.user ADD COLUMN joined_by_link BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE accounts.invite_link (
  tenant_id             UUID PRIMARY KEY REFERENCES tenancy.tenant(id),
  token_hash            BYTEA NOT NULL UNIQUE,
  allowed_email_domain  accounts.citext,
  created_by_user_id    UUID NOT NULL REFERENCES accounts.user(id),
  expires_at            TIMESTAMPTZ NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounts.invite_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.invite_link FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.invite_link
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Bootstrapping lookup by token hash: a joiner has no tenant context yet. Same
-- SECURITY DEFINER shape and search_path guard as 0001's resolve_* functions.
-- `creator_active_admin` lets the caller refuse a link whose creator has since
-- been demoted or removed without a second cross-tenant read.
--
-- REQUIRED GRANTS FOR REAL DEPLOYMENT (see 0001's note — not applied here):
--   GRANT EXECUTE ON FUNCTION accounts.resolve_invite_link_by_token(BYTEA) TO accounts_resolution;
CREATE OR REPLACE FUNCTION accounts.resolve_invite_link_by_token(p_token_hash BYTEA)
RETURNS TABLE (
  tenant_id             UUID,
  allowed_email_domain  accounts.citext,
  created_by_user_id    UUID,
  expires_at            TIMESTAMPTZ,
  created_at            TIMESTAMPTZ,
  creator_active_admin  BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT l.tenant_id, l.allowed_email_domain, l.created_by_user_id, l.expires_at, l.created_at,
           COALESCE((SELECT u.role = 'admin' AND u.status = 'active'
                     FROM accounts.user u WHERE u.id = l.created_by_user_id), false)
    FROM accounts.invite_link l
    WHERE l.token_hash = p_token_hash;
END;
$$;
