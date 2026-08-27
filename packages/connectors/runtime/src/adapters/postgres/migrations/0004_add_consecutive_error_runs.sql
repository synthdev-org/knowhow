-- connectors/runtime/ owns connector_sync_state (architecture rule 11).
-- Adds the chronic-quarantine escalation counter retry-policy.ts's
-- CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING now feeds off (see
-- sync-state.ts's SyncState doc comment) — DISTINCT from
-- consecutive_failures/consecutive_reschedules, which both reset to 0
-- whenever a run makes partial progress before failing
-- (sync-state-transition.ts's progress-aware failure counting). Without a
-- counter that survives that reset, a container which reliably delivers one
-- page and then errors on every single run would retry forever at base
-- backoff and never quarantine — this column tracks "consecutive runs that
-- did not end in a full success", incremented on every connector-error
-- regardless of progress, reset only by a genuinely completed (terminal
-- page) sync. Defaults to 0 so existing rows read as "no chronic streak yet",
-- the same starting point a brand-new row gets. No RLS re-declaration
-- needed, RLS is table-level and was already applied by
-- 0001_create_connector_sync_state.sql.

ALTER TABLE connector_sync_state ADD COLUMN consecutive_error_runs INT NOT NULL DEFAULT 0;
