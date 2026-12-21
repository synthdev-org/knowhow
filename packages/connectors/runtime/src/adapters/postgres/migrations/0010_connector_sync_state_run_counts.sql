-- connectors/runtime/ owns connector_sync_state (architecture rule 11).
-- docs/specs/spec-connector-health.md "Amendment: diagnostic detail": the last
-- run's delivered/failed document counts, and where `last_error` came from
-- ('run' = a ConnectorError ended the run; 'documents' = the run completed but
-- individual documents failed), so the admin can tell a failed run from a
-- completed-with-errors one. Defaults read as "nothing recorded yet" for
-- existing rows; RLS is table-level and already applied by 0001.

ALTER TABLE connector_sync_state ADD COLUMN last_run_documents_delivered INT NOT NULL DEFAULT 0;
ALTER TABLE connector_sync_state ADD COLUMN last_run_documents_failed INT NOT NULL DEFAULT 0;
ALTER TABLE connector_sync_state ADD COLUMN last_error_origin TEXT
  CHECK (last_error_origin IN ('run', 'documents'));
