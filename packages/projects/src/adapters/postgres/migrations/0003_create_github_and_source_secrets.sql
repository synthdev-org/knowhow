-- Phase 7A/7B/7D (plan-project-onboarding.md): sealed credentials and the GitHub App connection state. All three tables are
-- owned by projects/ (rule 11) and tenant-scoped with the canonical RLS template (ENABLE + FORCE + tenant_isolation).
--
-- Every secret column holds a SEALED value `{"keyId": "...", "ciphertext": "<base64>"}` (SecretProtector): AES-256-GCM with the
-- (tenant, record id, kind) bound as authenticated data, so a row copied elsewhere cannot be opened. No plaintext secret, no
-- GitHub token and no OAuth code is ever stored. Installation tokens are minted per fetch and kept in memory only.

-- One connection per GitHub organisation or user account (D20): the app registered under that account by manifest flow.
CREATE TABLE github_connection (
  tenant_id            UUID NOT NULL,
  id                   UUID NOT NULL,
  account_login        TEXT NOT NULL,
  account_type         TEXT NOT NULL CHECK (account_type IN ('organization','user')),
  app_id               BIGINT NOT NULL,
  app_slug             TEXT NOT NULL,
  client_id            TEXT NOT NULL,
  sealed_private_key   JSONB NOT NULL,
  sealed_client_secret JSONB NOT NULL,
  installation_id      BIGINT,
  status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','connected','revoked')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX uq_github_connection_account ON github_connection (tenant_id, lower(account_login));
-- An installation is bound to at most one tenant, ever: GLOBAL on purpose (a unique index is enforced across RLS), so a second
-- tenant cannot claim an installation another already proved ownership of.
CREATE UNIQUE INDEX uq_github_connection_installation ON github_connection (installation_id) WHERE installation_id IS NOT NULL;
ALTER TABLE github_connection ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_connection FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON github_connection USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Single-use, session-bound `state` for the manifest and install redirects. Only the SHA-256 of the state is stored.
CREATE TABLE github_connect_state (
  tenant_id     UUID NOT NULL,
  state_hash    TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  purpose       TEXT NOT NULL CHECK (purpose IN ('manifest','install')),
  account_login TEXT NOT NULL,
  account_type  TEXT NOT NULL CHECK (account_type IN ('organization','user')),
  connection_id UUID,
  expires_at    TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, state_hash)
);
ALTER TABLE github_connect_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_connect_state FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON github_connect_state USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- A pasted fine-grained token (Phase 7D), sealed. Cascades with its source: deleting the source deletes the token.
CREATE TABLE project_source_secret (
  tenant_id  UUID NOT NULL,
  source_id  UUID NOT NULL,
  sealed     JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source_id),
  FOREIGN KEY (tenant_id, source_id) REFERENCES project_source (tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE project_source_secret ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_source_secret FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_source_secret USING (tenant_id = current_setting('app.tenant_id')::uuid);
