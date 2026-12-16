-- docs/plans/plan-fix-tenant-sso.md Phase 4 (D3, G1): an SSO identity is keyed
-- on issuer + subject, so an equal `sub` from another IdP is not the same person.
--
-- `issuer` is the configured oidc_config.issuer string, verbatim, both here and
-- in every lookup. The backfill assumes existing identities came from the
-- tenant's current issuer. Nullable so the previous image keeps inserting; the
-- new image never matches a row without one.
ALTER TABLE accounts.oidc_identity ADD COLUMN issuer TEXT;

-- The migration role runs with no app.tenant_id, so FORCE is lifted around the
-- data step (as in 0007, inside the runner's one transaction).
ALTER TABLE accounts.oidc_identity NO FORCE ROW LEVEL SECURITY;
ALTER TABLE accounts.oidc_config NO FORCE ROW LEVEL SECURITY;

UPDATE accounts.oidc_identity i
SET issuer = c.issuer
FROM accounts.oidc_config c
WHERE c.tenant_id = i.tenant_id;

ALTER TABLE accounts.oidc_config FORCE ROW LEVEL SECURITY;
ALTER TABLE accounts.oidc_identity FORCE ROW LEVEL SECURITY;

ALTER TABLE accounts.oidc_identity
  ADD CONSTRAINT oidc_identity_tenant_issuer_subject_key UNIQUE (tenant_id, issuer, subject),
  ADD CONSTRAINT oidc_identity_tenant_user_issuer_key UNIQUE (tenant_id, user_id, issuer),
  DROP CONSTRAINT oidc_identity_tenant_id_subject_key;

-- An overload: the two-argument resolver (0006) stays for rollback.
CREATE OR REPLACE FUNCTION accounts.resolve_oidc_identity_by_subject(p_tenant_id UUID, p_issuer TEXT, p_subject TEXT)
RETURNS TABLE (
  id          UUID,
  tenant_id   UUID,
  user_id     UUID,
  issuer      TEXT,
  subject     TEXT,
  created_at  TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT i.id, i.tenant_id, i.user_id, i.issuer, i.subject, i.created_at
    FROM accounts.oidc_identity i
    WHERE i.tenant_id = p_tenant_id AND i.issuer = p_issuer AND i.subject = p_subject;
END;
$$;

-- REQUIRED GRANT FOR REAL DEPLOYMENT, NOT APPLIED BY THIS MIGRATION (see 0001's
-- identical note):
--   GRANT EXECUTE ON FUNCTION accounts.resolve_oidc_identity_by_subject(UUID, TEXT, TEXT) TO accounts_resolution;
