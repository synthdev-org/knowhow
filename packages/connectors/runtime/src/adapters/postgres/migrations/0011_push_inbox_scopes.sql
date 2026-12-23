-- connectors/runtime/ owns connector_push_inbox (architecture rule 11).
-- spec-agent-notes.md D3: an optional per-event scopes override, written only
-- by IngestSourcedPushEvent for sources registered with a scopes allow-list
-- (and re-checked at delivery). NULL for every webhook row, which always uses
-- the container's defaults. Expand-only: nullable, no default, no rewrite;
-- RLS is table-level and already applied by 0005.
ALTER TABLE connector_push_inbox ADD COLUMN scopes TEXT[];
