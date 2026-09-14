-- Additive columns for HMAC signature verification
-- (docs/plans/plan-webhook-completion.md Phase 2, closing spec-webhook-
-- connector.md's decision log #2/#4). All-nullable/defaulted — every
-- existing container silently keeps "no signing secret configured" behavior
-- (spec's own "off-by-default for existing containers" rollout stance).
--
-- `connectors/webhook` still owns exactly this table (architecture rule 11)
-- — these three columns are written only by THIS module's own
-- CreateWebhookContainer/UpdateWebhookContainer (app/), via the injected
-- SigningSecretCipher, and read only by ReceiveWebhook (app/) at signature-
-- verification time.
--
-- `signing_secret_ciphertext` — reversibly AES-256-GCM encrypted (NOT
-- hashed — spec-webhook-connector.md's HMAC storage decision) via
-- `@knowhow/crypto`, the same `nonce || ciphertext || authTag` wire format
-- `knowhow-enterprise`'s `tier1_sso.oidc_config.client_secret_ciphertext`
-- uses for its own OIDC client secret (formerly `accounts.oidc_config`
-- before its Phase 3–4 extraction). `NULL` means "no signing secret
-- configured" — verification stays skipped for that container.
--
-- `signing_header_name` — the request header carrying `t=<ts>,v1=<hex>`
-- (e.g. "x-webhook-signature"). `NULL` alongside a `NULL` ciphertext for an
-- unconfigured container; write-time validation (create-webhook-
-- container.ts) requires it whenever a signing secret is set.
--
-- `signing_tolerance_seconds` — the Stripe-style replay-window tolerance,
-- NOT NULL with a 300-second (5 minute) default (spec's decided default),
-- CHECK'd positive so a misconfigured zero/negative value can never silently
-- reject every request or accept a stale one.

ALTER TABLE webhook_container
  ADD COLUMN signing_secret_ciphertext  BYTEA,
  ADD COLUMN signing_header_name        TEXT,
  ADD COLUMN signing_tolerance_seconds  INT NOT NULL DEFAULT 300 CHECK (signing_tolerance_seconds > 0);
