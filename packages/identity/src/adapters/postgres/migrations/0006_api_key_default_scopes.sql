-- plan-rag-gaps-2026-12.md Phase 7 (Q10: api_key only). Expand-only: a nullable column, so old code and
-- old rows are unaffected. NULL = no default. Populates Principal.scopes (ranking and annotations only,
-- never authorization: INV-S9).
ALTER TABLE identity.api_key
  ADD COLUMN default_scopes TEXT[]
  CHECK (default_scopes IS NULL OR cardinality(default_scopes) BETWEEN 1 AND 20);

-- A function's RETURNS TABLE cannot change in place, so drop and recreate. The drop loses the function's ACL, so
-- the EXECUTE grantees are captured first and re-granted below (code review round 1), for any role, not just
-- identity_resolution. A NULL proacl means the default ACL, which the new function gets on its own.
DROP TABLE IF EXISTS pg_temp.resolve_api_key_acl;
CREATE TEMP TABLE resolve_api_key_acl AS
  SELECT p.proacl IS NOT NULL AS custom, x.grantee
  FROM pg_proc p
  LEFT JOIN LATERAL aclexplode(p.proacl) x ON x.privilege_type = 'EXECUTE'
  WHERE p.oid = 'identity.resolve_api_key(bytea)'::regprocedure;

DROP FUNCTION identity.resolve_api_key(BYTEA);

CREATE FUNCTION identity.resolve_api_key(hash BYTEA)
RETURNS TABLE (
  tenant_id       UUID,
  access_level    TEXT,
  subject         TEXT,
  status          TEXT,
  default_scopes  TEXT[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = identity, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT a.tenant_id, a.access_level, a.subject, a.status, a.default_scopes
    FROM identity.api_key a
    WHERE a.key_hash = hash;
END;
$$;

DO $$
DECLARE
  r RECORD;
BEGIN
  IF (SELECT bool_or(custom) FROM pg_temp.resolve_api_key_acl) THEN
    REVOKE ALL ON FUNCTION identity.resolve_api_key(BYTEA) FROM PUBLIC;
    FOR r IN SELECT grantee FROM pg_temp.resolve_api_key_acl WHERE grantee IS NOT NULL LOOP
      IF r.grantee = 0 THEN
        GRANT EXECUTE ON FUNCTION identity.resolve_api_key(BYTEA) TO PUBLIC;
      ELSIF EXISTS (SELECT FROM pg_roles WHERE oid = r.grantee) THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION identity.resolve_api_key(BYTEA) TO %I', (SELECT rolname FROM pg_roles WHERE oid = r.grantee));
      END IF;
    END LOOP;
  END IF;
  -- Fresh databases (no prior ACL): keep the original behaviour of granting the resolution role when it exists.
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'identity_resolution') THEN
    GRANT EXECUTE ON FUNCTION identity.resolve_api_key(BYTEA) TO identity_resolution;
  END IF;
END
$$;

DROP TABLE pg_temp.resolve_api_key_acl;
