-- Additive columns for manifest reconciliation (docs/plans/plan-webhook-
-- completion.md Phase 4, closing spec-webhook-connector.md's decision log
-- #5). All-nullable/defaulted except `full_sync_enabled` itself (NOT NULL
-- DEFAULT false) — every existing container silently keeps "no full-sync
-- manifest accepted" behavior (spec's own "off-by-default for existing
-- containers" rollout stance).
--
-- `connectors/webhook` still owns exactly this table (architecture rule 11)
-- — these four columns are written only by THIS module's own
-- CreateWebhookContainer/UpdateWebhookContainer (full_sync_enabled) and via
-- the composition-root onReconciliationCompleted bridge from
-- connectors/runtime's DeliverManifestReconciliations
-- (last_reconciliation_at/last_reconciliation_deleted_count/
-- last_reconciliation_error, through WebhookContainerStore
-- .recordReconciliationCompleted) — never a cross-module write against this
-- table directly.
--
-- `full_sync_enabled` — the manifest-reconciliation opt-in. Read by
-- ReceiveWebhook (a `full_sync: true` request against a container with this
-- `false` gets `422 full_sync_not_enabled`) and by the composition-root
-- `isReconciliationEligible` claim-time recheck.
--
-- `last_reconciliation_at`/`last_reconciliation_deleted_count`/
-- `last_reconciliation_error` — the manifest-reconciliation quarter of the
-- container health surface (mirrors the existing last_delivered_at/
-- last_error/last_error_at fields migration 0002 added for the push-inbox
-- side). `NULL` until the first reconciliation for this container completes
-- (`done` or `quarantined` — plan's own "terminal outcome only" rule).
--
-- `full_sync_requires_signing` — the HMAC-required-for-full-sync invariant's
-- actual source of truth (plan's Assumptions: "Database CHECK constraint ...
-- the actual source of truth, atomic regardless of how the app layer
-- computes its write"). Safe to add: `full_sync_enabled` defaults `false`
-- for every existing row, and the referenced `signing_secret_ciphertext`
-- column already exists from Phase 2's migration `0003`, which the repo's
-- migration runner applies first by filename ordering within this module.
-- `PgWebhookContainerStore.insert()`/`update()` catch a `23514`
-- (check_violation) error against this specific constraint and remap it to
-- the domain's `ValidationError` — the app-level pre-check
-- (`validateWebhookContainerFields`) is the friendly `400` most callers hit;
-- this constraint is the backstop for the rare race a concurrent update can
-- still produce (plan's Assumptions).

ALTER TABLE webhook_container
  ADD COLUMN full_sync_enabled                BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN last_reconciliation_at            TIMESTAMPTZ NULL,
  ADD COLUMN last_reconciliation_deleted_count INT NULL,
  ADD COLUMN last_reconciliation_error         TEXT NULL;

ALTER TABLE webhook_container
  ADD CONSTRAINT full_sync_requires_signing
  CHECK (NOT full_sync_enabled OR signing_secret_ciphertext IS NOT NULL);
