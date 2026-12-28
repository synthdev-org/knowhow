-- connectors/runtime/ owns connector_push_inbox (architecture rule 11).
-- spec-shared-memory.md Phase 1 decision 8: carry a note's visibility/owner through the
-- inbox to indexing. Expand-only: nullable, no default, no rewrite; NULL means 'org'
-- (every webhook row). RLS is table-level and already applied by 0005.
ALTER TABLE connector_push_inbox ADD COLUMN IF NOT EXISTS visibility TEXT;
ALTER TABLE connector_push_inbox ADD COLUMN IF NOT EXISTS owner_subject TEXT;

-- Rows queued before this migration carry NULL visibility; agent-notes delivery parks NULL as
-- visibility_missing, which would lose in-flight notes. Backfill them as 'org' (their pre-upgrade
-- semantics) with the owner parsed from the bare source id '<member uuid>/<key>'. Idempotent.
UPDATE connector_push_inbox
   SET visibility = 'org',
       owner_subject = 'user:' || substring(event->'document'->>'sourceId' from '^([0-9a-f-]{36})/')
 WHERE source = 'agent-notes'
   AND visibility IS NULL
   AND event->>'type' = 'upsert'
   AND event->'document'->>'sourceId' ~ '^[0-9a-f-]{36}/';
