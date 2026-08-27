-- connectors/runtime/ owns connector_sync_state (architecture rule 11).
-- Adds the backoff-scheduling column retry-policy.ts's
-- computeNextAttemptDelayMs feeds (see sync-state.ts's SyncState doc
-- comment) — no RLS re-declaration needed, RLS is table-level and was
-- already applied by 0001_create_connector_sync_state.sql.

ALTER TABLE connector_sync_state ADD COLUMN next_attempt_at timestamptz NULL;
