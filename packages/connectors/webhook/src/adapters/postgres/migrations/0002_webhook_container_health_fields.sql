-- Additive columns for the container health surface spec-webhook-connector.md
-- normatively requires ("Durable inbox": "Webhook containers get a sync-
-- state-equivalent health surface (last received, last delivered, parked-
-- event count, last error) from the inbox plus webhook_container, exposed
-- through the same management plane that created the container — a
-- container silently failing to index is the push analogue of a quarantined
-- pull container and must be equally visible").
--
-- `connectors/webhook` still owns exactly this table (architecture rule 11)
-- — these four columns are written by THIS module's own ReceiveWebhook
-- (last_received_at) and by composition-root-wired callbacks from
-- connectors/runtime's DeliverPushEvents (last_delivered_at/last_error/
-- last_error_at), never by connectors/runtime reaching into this table
-- directly (rule 7 — cross-module calls through public ports only; see
-- WebhookContainerStore.recordDelivered/recordDeliveryError's own doc
-- comments). "Parked-event count" is deliberately NOT stored here — it's a
-- live read from connector_push_inbox (connectors/runtime's own table),
-- composed at query time by GetWebhookContainerHealth.
--
-- All four nullable: a container with no traffic yet, or that has never
-- failed, legitimately has no value for one or more of these.

ALTER TABLE webhook_container
  ADD COLUMN last_received_at  TIMESTAMPTZ,
  ADD COLUMN last_delivered_at TIMESTAMPTZ,
  ADD COLUMN last_error        TEXT,
  ADD COLUMN last_error_at     TIMESTAMPTZ;
