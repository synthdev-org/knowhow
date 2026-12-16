-- One active OIDC claim per email domain (spec-sso.md, 2026-12-16 amendment).
--
-- Existing duplicates are ALL disabled, with enforcement cleared: there is no
-- way to tell which claim is legitimate. Password login keeps working; an
-- admin re-saving the config re-enables it, if the domain is still free.
--
-- The migration role owns the table but runs with no app.tenant_id, so FORCE
-- is lifted around the data step. The runner applies this file in one
-- transaction, so no other session ever sees the table unforced.
ALTER TABLE accounts.oidc_config NO FORCE ROW LEVEL SECURITY;

-- PARTITION BY uses citext's own equality, so this needs no search_path.
UPDATE accounts.oidc_config
SET status = 'disabled', sso_enforced = false, updated_at = now()
WHERE id IN (
  SELECT d.id
  FROM (
    SELECT id, count(*) OVER (PARTITION BY allowed_email_domain) AS claims
    FROM accounts.oidc_config
    WHERE status = 'active'
  ) d
  WHERE d.claims > 1
);

ALTER TABLE accounts.oidc_config FORCE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX oidc_config_active_domain_key
  ON accounts.oidc_config (allowed_email_domain)
  WHERE status = 'active';

-- Same signature as 0006's, so existing grants stay.
CREATE OR REPLACE FUNCTION accounts.resolve_oidc_config_by_domain(p_domain accounts.citext)
RETURNS TABLE (
  id                          UUID,
  tenant_id                   UUID,
  issuer                      TEXT,
  client_id                   TEXT,
  allowed_email_domain        accounts.citext,
  sso_enforced                BOOLEAN,
  has_been_used_successfully  BOOLEAN,
  status                      TEXT,
  created_at                  TIMESTAMPTZ,
  updated_at                  TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = accounts, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT c.id, c.tenant_id, c.issuer, c.client_id, c.allowed_email_domain, c.sso_enforced,
           c.has_been_used_successfully, c.status, c.created_at, c.updated_at
    FROM accounts.oidc_config c
    WHERE c.allowed_email_domain = p_domain AND c.status = 'active';
END;
$$;
