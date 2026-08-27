-- connectors/runtime/ owns connector_sync_state (architecture rule 11).
-- Adds the backoff-DELAY escalation counter retry-policy.ts's
-- computeNextAttemptDelayMs now feeds off (see sync-state.ts's SyncState doc
-- comment) — DISTINCT from consecutive_failures, which stays reserved for
-- the quarantine-ceiling signal and must never be inflated by rate-limiting
-- (retry-policy.ts's decideOutcomeForError "JUDGMENT CALL" doc comment).
-- Defaults to 0 so existing rows (never having rescheduled under this
-- counter) read as "no escalation yet", the same starting point a
-- brand-new row gets. No RLS re-declaration needed, RLS is table-level and
-- was already applied by 0001_create_connector_sync_state.sql.

ALTER TABLE connector_sync_state ADD COLUMN consecutive_reschedules INT NOT NULL DEFAULT 0;
