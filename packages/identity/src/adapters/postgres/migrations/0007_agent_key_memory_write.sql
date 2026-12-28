-- spec-shared-memory.md D5/OQ2 (plan-agent-memory.md Phase 2): the member's own credential carries a
-- memory_write capability, set at issue time. Expand-only: existing keys stay read-only (DEFAULT false).
ALTER TABLE identity.agent_key ADD COLUMN memory_write BOOLEAN NOT NULL DEFAULT false;

-- RETURNS TABLE cannot change in place, so drop and recreate. The drop loses the ACL, so EXECUTE grantees are
-- captured first and re-granted (same pattern as 0006). A NULL proacl means the default ACL.
DROP TABLE IF EXISTS pg_temp.resolve_agent_key_acl;
CREATE TEMP TABLE resolve_agent_key_acl AS
  SELECT p.proacl IS NOT NULL AS custom, x.grantee
  FROM pg_proc p
  LEFT JOIN LATERAL aclexplode(p.proacl) x ON x.privilege_type = 'EXECUTE'
  WHERE p.oid = 'identity.resolve_agent_key(bytea)'::regprocedure;

DROP FUNCTION identity.resolve_agent_key(BYTEA);

CREATE FUNCTION identity.resolve_agent_key(hash BYTEA)
RETURNS TABLE (
  tenant_id     UUID,
  user_id       UUID,
  display_name  TEXT,
  status        TEXT,
  expires_at    TIMESTAMPTZ,
  memory_write  BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, identity
AS $$
BEGIN
  RETURN QUERY
    SELECT k.tenant_id, k.user_id, k.display_name, k.status, k.expires_at, k.memory_write
    FROM identity.agent_key k
    WHERE k.key_hash = hash;
END;
$$;

REVOKE ALL ON FUNCTION identity.resolve_agent_key(BYTEA) FROM PUBLIC;
DO $$
DECLARE
  r RECORD;
BEGIN
  IF (SELECT bool_or(custom) FROM pg_temp.resolve_agent_key_acl) THEN
    FOR r IN SELECT grantee FROM pg_temp.resolve_agent_key_acl WHERE grantee IS NOT NULL AND grantee <> 0 LOOP
      IF EXISTS (SELECT FROM pg_roles WHERE oid = r.grantee) THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION identity.resolve_agent_key(BYTEA) TO %I', (SELECT rolname FROM pg_roles WHERE oid = r.grantee));
      END IF;
    END LOOP;
  END IF;
  EXECUTE format('GRANT EXECUTE ON FUNCTION identity.resolve_agent_key(BYTEA) TO %I', current_user);
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'identity_resolution') THEN
    GRANT EXECUTE ON FUNCTION identity.resolve_agent_key(BYTEA) TO identity_resolution;
  END IF;
END
$$;

DROP TABLE pg_temp.resolve_agent_key_acl;
