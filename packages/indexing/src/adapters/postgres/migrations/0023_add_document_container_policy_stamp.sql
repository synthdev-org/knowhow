-- indexing/ owns `documents` (architecture rule 11). Denormalised policy stamp
-- (docs/plans/plan-container-indexing-policy.md Phase 1, A3): container_key is
-- NULL for rows indexed before this shipped (A4, no backfill), and
-- llm_enrichment defaults true so existing rows keep today's behaviour.
-- Expand-only; inert until Phase 2 writes the columns.
--
-- Same lock_timeout rationale as 0020 (brief ACCESS EXCLUSIVE on the hottest
-- table); SET LOCAL scopes to this file's transaction. Rollback: DROP COLUMN.
SET LOCAL lock_timeout = '5s';

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS container_key TEXT NULL,
  ADD COLUMN IF NOT EXISTS llm_enrichment BOOLEAN NOT NULL DEFAULT true;

-- LOCK BEHAVIOUR (review pass 4 #2): the migration runner executes each file inside one transaction (see the
-- SET LOCAL above) and has no non-transactional path, so CREATE INDEX CONCURRENTLY is not available and the two
-- plain builds below take a SHARE lock that BLOCKS WRITES to `documents` until each finishes. Apply during a quiet
-- window with connectors paused (the Phase 2 rollout already requires that). Reads are unaffected.
CREATE INDEX IF NOT EXISTS idx_documents_container_policy ON documents (tenant_id, source, container_key);

-- Review pass 2 (#7): partial index so the community job's "this tenant's policy-flagged documents" lookup
-- (pg-community-store.ts) is index-only and tiny (flagged rows are the minority).
CREATE INDEX IF NOT EXISTS idx_documents_llm_disabled ON documents (tenant_id, id) WHERE llm_enrichment = false;

-- Review pass 5 (A): partial index for the admin screen's "unstamped documents per source" count. Only legacy
-- NULL-key rows are indexed, so it is tiny and shrinks as documents get stamped.
CREATE INDEX IF NOT EXISTS idx_documents_unstamped ON documents (tenant_id, source) WHERE container_key IS NULL;
