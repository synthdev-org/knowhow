-- accounts/ owns exactly this schema (architecture rule 11 — one module, one
-- data owner). Reproduced verbatim from docs/specs/spec-accounts.md's "Data
-- ownership and schema" section — all four tables (accounts.user,
-- accounts.invitation, accounts.session, accounts.password_reset), all
-- constraints/defaults/checks, CITEXT for globally-unique-and-case-
-- insensitive email, and ENABLE + FORCE ROW LEVEL SECURITY + the
-- "tenant_isolation" policy on every one of them, exactly per
-- packages/identity/src/adapters/postgres/migrations/0001_identity_schema.sql's
-- pattern.
--
-- PINNED TO THE DEFAULT POOL, NEVER db_target-ROUTED (spec-accounts.md "The
-- bootstrapping exception" / Decision log #11 — same reasoning
-- identity/'s own migration states for identity.api_key): every entry path
-- into this module (login by email, invitation acceptance by token, session
-- resolution by token, password reset by token) is a lookup that YIELDS the
-- tenant, so which Postgres instance to query cannot depend on an answer the
-- query is supposed to produce. A tenant moved to a dedicated `db_target`
-- keeps its content data there, but its account/credential rows stay on the
-- default pool — the same tradeoff identity.api_key already accepted. This
-- is also what makes the `REFERENCES tenancy.tenant(id)` foreign keys below
-- valid: both sides are pinned to the same instance.
--
-- gen_random_uuid() is built into Postgres core since v13 — no pgcrypto
-- extension needed (Postgres is pinned to 16). CITEXT is a contrib
-- extension, not built in, hence the explicit CREATE EXTENSION below.
--
-- Installed WITH SCHEMA accounts (not the default `public`) and every
-- `CITEXT` column/parameter/return type below is schema-qualified
-- (`accounts.citext`) rather than bare: the four SECURITY DEFINER functions
-- pin `SET search_path = accounts, pg_catalog` (deliberately excluding
-- `public` — see the search-path-hijack note below), so if citext's type
-- AND its comparison operators lived in `public` instead, an unqualified
-- `WHERE u.email = p_email` inside those functions would fail to resolve
-- the `citext = citext` operator at all once `public` is out of the search
-- path. Installing into `accounts` keeps both the type and its operators
-- reachable under the exact same restricted search_path the functions use.

CREATE SCHEMA IF NOT EXISTS accounts;

CREATE EXTENSION IF NOT EXISTS citext SCHEMA accounts;

CREATE TABLE accounts.user (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenancy.tenant(id),  -- FK valid: both pinned to default pool
  email          accounts.citext NOT NULL UNIQUE,   -- globally unique; case-insensitive (CITEXT)
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounts.user ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.user FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.user
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE TABLE accounts.invitation (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenancy.tenant(id),
  email               accounts.citext NOT NULL,
  role                TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  invited_by_user_id  UUID NOT NULL REFERENCES accounts.user(id),
  token_hash          BYTEA NOT NULL UNIQUE,
  status              TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at          TIMESTAMPTZ NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounts.invitation ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.invitation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.invitation
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE TABLE accounts.session (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES accounts.user(id),
  tenant_id    UUID NOT NULL REFERENCES tenancy.tenant(id),
  token_hash   BYTEA NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ
);
ALTER TABLE accounts.session ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.session FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.session
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE TABLE accounts.password_reset (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES tenancy.tenant(id),
  user_id      UUID NOT NULL REFERENCES accounts.user(id),
  token_hash   BYTEA NOT NULL UNIQUE,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'used', 'expired')),
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounts.password_reset ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.password_reset FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.password_reset
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Base-table RLS above governs the MANAGEMENT path only (list/invite/
-- change-role/remove members, all scoped to a known tenantId from an
-- already-resolved Session — spec-accounts.md "Invitations, login, password
-- reset, and the bootstrapping subtlety"). The RESOLUTION path (by email /
-- invitation token / session token / password-reset token) does not go
-- through this policy at all — it runs before any tenant context exists, so
-- the policy's `current_setting('app.tenant_id')` predicate would evaluate
-- against NULL and fail closed (match no rows). See the SECURITY DEFINER
-- functions below, identical in shape to identity.resolve_api_key.
--
-- SECURITY: `SET search_path` is fixed explicitly inside each function body
-- (`accounts, pg_catalog`) rather than left to inherit the caller's session
-- search_path — an unqualified SECURITY DEFINER function is a classic
-- Postgres search-path-hijack vector (a caller who can create objects
-- earlier in their own search_path could otherwise shadow an unqualified
-- reference inside the function and have it execute with the function
-- owner's privileges).

-- Parameters are named `p_*` rather than matching the column name they're
-- compared against (e.g. `p_email` vs. `accounts.user.email`) — plpgsql's
-- default `#variable_conflict error` setting raises "column reference ...
-- is ambiguous" if a parameter/variable shares a bare name with a queried
-- column, so this is a correctness requirement, not a style choice. The
-- callable signature (type + position: `resolve_user_by_email(accounts.citext)`,
-- etc.) is unaffected — every adapter call site below is positional
-- (`SELECT * FROM accounts.resolve_user_by_email($1)`), never by named
-- argument, mirroring identity.resolve_api_key(hash BYTEA)'s own
-- non-colliding parameter name for the same reason.

CREATE OR REPLACE FUNCTION accounts.resolve_user_by_email(p_email accounts.citext)
RETURNS TABLE (
  id             UUID,
  tenant_id      UUID,
  email          accounts.citext,
  password_hash  TEXT,
  role           TEXT,
  status         TEXT,
  created_at     TIMESTAMPTZ,
  updated_at     TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT u.id, u.tenant_id, u.email, u.password_hash, u.role, u.status, u.created_at, u.updated_at
    FROM accounts.user u
    WHERE u.email = p_email;
END;
$$;

CREATE OR REPLACE FUNCTION accounts.resolve_invitation_by_token(p_token_hash BYTEA)
RETURNS TABLE (
  id                  UUID,
  tenant_id           UUID,
  email               accounts.citext,
  role                TEXT,
  invited_by_user_id  UUID,
  token_hash          BYTEA,
  status              TEXT,
  expires_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT i.id, i.tenant_id, i.email, i.role, i.invited_by_user_id, i.token_hash, i.status,
           i.expires_at, i.created_at
    FROM accounts.invitation i
    WHERE i.token_hash = p_token_hash;
END;
$$;

CREATE OR REPLACE FUNCTION accounts.resolve_session_by_token(p_token_hash BYTEA)
RETURNS TABLE (
  id          UUID,
  user_id     UUID,
  tenant_id   UUID,
  token_hash  BYTEA,
  created_at  TIMESTAMPTZ,
  expires_at  TIMESTAMPTZ,
  revoked_at  TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT s.id, s.user_id, s.tenant_id, s.token_hash, s.created_at, s.expires_at, s.revoked_at
    FROM accounts.session s
    WHERE s.token_hash = p_token_hash;
END;
$$;

CREATE OR REPLACE FUNCTION accounts.resolve_password_reset_by_token(p_token_hash BYTEA)
RETURNS TABLE (
  id          UUID,
  tenant_id   UUID,
  user_id     UUID,
  token_hash  BYTEA,
  status      TEXT,
  expires_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT p.id, p.tenant_id, p.user_id, p.token_hash, p.status, p.expires_at, p.created_at
    FROM accounts.password_reset p
    WHERE p.token_hash = p_token_hash;
END;
$$;

-- REQUIRED GRANTS FOR REAL DEPLOYMENT — NOT APPLIED BY THIS MIGRATION.
--
-- This migration runs as the same single (superuser, in the local
-- compose/CI environment — see packages/tenancy's rls-isolation.integration
-- test comment) role used everywhere else in this repo's bootstrap, so there
-- is no separate least-privilege "resolution" role to grant to yet, and this
-- migration cannot safely GRANT to a role name that may not exist in every
-- environment it runs against. What a real deployment still needs, before
-- this schema is exposed to untrusted resolution traffic, is a dedicated DB
-- role (name TBD by ops, e.g. `accounts_resolution`) with EXACTLY:
--
--   GRANT USAGE ON SCHEMA accounts TO accounts_resolution;
--   GRANT EXECUTE ON FUNCTION accounts.resolve_user_by_email(accounts.citext) TO accounts_resolution;
--   GRANT EXECUTE ON FUNCTION accounts.resolve_invitation_by_token(BYTEA) TO accounts_resolution;
--   GRANT EXECUTE ON FUNCTION accounts.resolve_session_by_token(BYTEA) TO accounts_resolution;
--   GRANT EXECUTE ON FUNCTION accounts.resolve_password_reset_by_token(BYTEA) TO accounts_resolution;
--   -- and NO direct SELECT/INSERT/UPDATE/DELETE on accounts.user,
--   -- accounts.invitation, accounts.session, or accounts.password_reset for
--   -- that role — it must be able to neither enumerate any of the four
--   -- stores nor read a row it does not already hold the exact email/token
--   -- for (spec-accounts.md "The bootstrapping exception").
--
-- The tenant-scoped MANAGEMENT path (list/invite/change-role/remove members,
-- issue/accept/revoke invitations, login-session issuance/revocation,
-- password-reset issuance) is expected to run as a different, broader-
-- privileged role that DOES have ordinary SELECT/INSERT/UPDATE on the four
-- base tables and is subject to the tenant_isolation RLS policies above
-- under a known SET LOCAL app.tenant_id.
