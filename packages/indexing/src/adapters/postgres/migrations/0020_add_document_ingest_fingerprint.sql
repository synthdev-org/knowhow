-- indexing/ owns `documents` (architecture rule 11). Ingest dedup / unchanged-skip
-- (docs/plans/plan-workstream-7.md A1, Phase 3): one nullable stamp column.
-- DDL ONLY: no FK/CHECK/index/backfill. NULL means "never stamped" and always
-- takes the full write path, i.e. today's behavior, so the column is inert
-- until Phase 4's shadow decision reads it. The lookup is a primary-key probe
-- on the existing (tenant_id, source, source_id) unique key.
--
-- ADD COLUMN is metadata-only (PG 11+) but still takes a brief ACCESS EXCLUSIVE
-- on the hottest table and queues behind long transactions, blocking all
-- ingest/reads while it waits. SET LOCAL scopes to this file's transaction (the
-- runner wraps each file in one); on timeout the migration fails cleanly and
-- is re-run off-peak (idempotent via IF NOT EXISTS). Rollback: DROP COLUMN.
SET LOCAL lock_timeout = '5s';

ALTER TABLE documents ADD COLUMN IF NOT EXISTS ingest_fingerprint text NULL;
