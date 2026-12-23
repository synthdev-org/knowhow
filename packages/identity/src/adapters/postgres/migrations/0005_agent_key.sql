-- identity/ owns exactly this schema (architecture rule 11). Adds the
-- agent_note_key credential (docs/specs/spec-agent-notes.md D8/D13/D14,
-- plan-agent-notes.md Phase 2), modelled on 0003_webhook_token.sql with
-- three deliberate differences: the resolve function is NOT left callable
-- by PUBLIC (0003 never revoked it), the key carries an owner (user_id) and
-- an expiry, and at most two ACTIVE keys per user are enforced by the schema.

CREATE TABLE identity.agent_key (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenancy.tenant(id),
  key_hash      BYTEA NOT NULL UNIQUE,      -- SHA-256 of the presented token; NEVER the token itself
  user_id       UUID NOT NULL,              -- accounts.user.id: application-level reference only (rule 11), no FK
  display_name  TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 100),  -- snapshot at issue (D14)
  -- Two-active-keys limit (R7). A count cannot be a unique constraint, so each
  -- key takes one of two slots and the partial unique index below admits one
  -- ACTIVE key per (user, slot). The issuer claims a slot with INSERT ... ON
  -- CONFLICT DO NOTHING, which waits for a concurrent claimant, so two
  -- concurrent issues can never both land in a third slot.
  slot          SMALLINT NOT NULL CHECK (slot IN (1, 2)),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  last_used_at  TIMESTAMPTZ                 -- best-effort touch on successful resolve (R9b)
);

CREATE UNIQUE INDEX uq_agent_key_active_slot
  ON identity.agent_key (tenant_id, user_id, slot) WHERE status = 'active';

-- Management-path RLS (issue/list/revoke under a known app.tenant_id); the
-- same tenant_isolation template as 0001/0003. Resolution goes through the
-- SECURITY DEFINER function below instead.
ALTER TABLE identity.agent_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.agent_key FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity.agent_key
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_agent_key_tenant_user ON identity.agent_key (tenant_id, user_id);

-- Resolution-time lookup by hash, before any tenant context exists (see
-- identity.resolve_webhook_token). search_path is pinned with pg_catalog
-- first so no caller-created object can shadow a built-in. Takes only the
-- hash; returns only the principal fields. The tenant returned is the row's
-- own, so a key can never resolve into another tenant.
CREATE OR REPLACE FUNCTION identity.resolve_agent_key(hash BYTEA)
RETURNS TABLE (
  tenant_id     UUID,
  user_id       UUID,
  display_name  TEXT,
  status        TEXT,
  expires_at    TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, identity
AS $$
BEGIN
  RETURN QUERY
    SELECT k.tenant_id, k.user_id, k.display_name, k.status, k.expires_at
    FROM identity.agent_key k
    WHERE k.key_hash = hash;
END;
$$;

-- Postgres grants EXECUTE to PUBLIC on new functions by default; take it away,
-- then grant explicitly. The app role is the role this migration runs as (the
-- single role the app connects as, see grant-identity-resolution.sql.j2);
-- identity_resolution (ansible-provisioned, absent in dev/CI) gets EXECUTE
-- when it exists, and never SELECT on the table.
REVOKE ALL ON FUNCTION identity.resolve_agent_key(BYTEA) FROM PUBLIC;
DO $$
BEGIN
  EXECUTE format('GRANT EXECUTE ON FUNCTION identity.resolve_agent_key(BYTEA) TO %I', current_user);
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'identity_resolution') THEN
    GRANT EXECUTE ON FUNCTION identity.resolve_agent_key(BYTEA) TO identity_resolution;
  END IF;
END
$$;
