-- indexing/ owns documents, chunks and embeddings (architecture rule 11).
-- spec-shared-memory.md R1 + Phase 1 decisions 7/8: per-document visibility and owner.
-- Existing rows default to 'org' (existing notes migrate to org). New notes are written
-- 'private' by the application behind AGENT_NOTES_PRIVATE_ENABLED, never by this file.
-- chunks/embeddings do NOT carry copies: the RLS backstop is not shipped and every read joins documents, so
-- unwritten columns would default fail-open. Add them with their writers if the backstop ships.
-- ADD COLUMN with a constant default is metadata-only (PG 11+); lock_timeout as in 0020.
SET LOCAL lock_timeout = '5s';

ALTER TABLE documents ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'org';
ALTER TABLE documents ADD COLUMN IF NOT EXISTS owner_subject TEXT NULL;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS shared_by TEXT NULL;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS shared_at TIMESTAMPTZ NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_visibility_check') THEN
    ALTER TABLE documents ADD CONSTRAINT documents_visibility_check CHECK (visibility IN ('org', 'private')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_private_has_owner_check') THEN
    ALTER TABLE documents ADD CONSTRAINT documents_private_has_owner_check CHECK (visibility = 'org' OR owner_subject IS NOT NULL) NOT VALID;
  END IF;
END $$;
-- NOT VALID takes no table scan under the lock; VALIDATE scans holding only SHARE UPDATE EXCLUSIVE (writers continue).
ALTER TABLE documents VALIDATE CONSTRAINT documents_visibility_check;
ALTER TABLE documents VALIDATE CONSTRAINT documents_private_has_owner_check;

CREATE INDEX IF NOT EXISTS idx_documents_tenant_source_owner ON documents (tenant_id, source, owner_subject);

-- Backfill note owners from source_id 'agent-notes:<member uuid>/<key>'. Rows stay 'org'.
-- Unparseable note ids keep owner NULL and are counted. Idempotent: only touches NULL owners.
DO $$
DECLARE
  started timestamptz := clock_timestamp();
  backfilled bigint;
  unparseable bigint;
BEGIN
  UPDATE documents
     SET owner_subject = 'user:' || substring(source_id from '^agent-notes:([0-9a-f-]{36})/')
   WHERE source = 'agent-notes'
     AND owner_subject IS NULL
     AND source_id ~ '^agent-notes:[0-9a-f-]{36}/';
  GET DIAGNOSTICS backfilled = ROW_COUNT;

  SELECT count(*) INTO unparseable FROM documents
   WHERE source = 'agent-notes' AND owner_subject IS NULL;

  IF unparseable > 0 THEN
    RAISE WARNING 'notes_backfilled=% owner_unparseable_count=% duration_ms=%',
      backfilled, unparseable, (extract(epoch FROM clock_timestamp() - started) * 1000)::bigint;
  ELSE
    RAISE NOTICE 'notes_backfilled=% owner_unparseable_count=% duration_ms=%',
      backfilled, unparseable, (extract(epoch FROM clock_timestamp() - started) * 1000)::bigint;
  END IF;
END $$;
