-- docs/specs/spec-sso.md "Data ownership and schema" — accounts.oidc_config,
-- reproduced per that section's SQL block, plus plan-sso-delivery.md Phase
-- 2's own CITEXT amendment for allowed_email_domain (see below). Same
-- RLS/FORCE-ROW-LEVEL-SECURITY/tenant_isolation shape as every other
-- accounts.* table (0001_accounts_schema.sql).
--
-- PINNED TO THE DEFAULT POOL, same reasoning as 0001's own header comment:
-- this is a management-path table only in this phase (no bootstrapping
-- resolution function reads it — R7/R10's SECURITY DEFINER resolvers are
-- Phase 4's addition, once a login flow needs to look this up before a
-- tenant context exists).
--
-- allowed_email_domain is accounts.citext (plan-sso-delivery.md Assumptions
-- — "Domain-match algorithm for R10's JIT gate is exact, case-insensitive
-- equality... Phase 2's migration uses CITEXT for allowed_email_domain,
-- mirroring accounts.user.email's own type choice in the same schema rather
-- than inventing a second normalization approach"). The citext extension is
-- already installed into the accounts schema by 0001.

CREATE TABLE accounts.oidc_config (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                  UUID NOT NULL UNIQUE REFERENCES tenancy.tenant(id),
  issuer                     TEXT NOT NULL,
  client_id                  TEXT NOT NULL,
  client_secret_ciphertext   BYTEA NOT NULL,   -- AES-256-GCM; see spec-sso.md "Client secret handling"
  allowed_email_domain       accounts.citext NOT NULL,
  sso_enforced               BOOLEAN NOT NULL DEFAULT false,
  has_been_used_successfully BOOLEAN NOT NULL DEFAULT false,   -- R11's guard flag
  status                     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounts.oidc_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.oidc_config FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.oidc_config
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
