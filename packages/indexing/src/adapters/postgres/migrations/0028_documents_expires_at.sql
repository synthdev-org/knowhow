-- indexing/ owns documents (architecture rule 11). plan-agent-memory.md Phase 3: per-document expiry.
-- Nullable and additive: NULL = never expires (every existing row). Nothing reads this column on a member path;
-- only the writer-side DocumentCatalog.listExpired (the expiry sweep) does, so RLS and viewer predicates are untouched.
-- ADD COLUMN without a default is metadata-only; lock_timeout as in 0020/0027.
SET LOCAL lock_timeout = '5s';

ALTER TABLE documents ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NULL;

-- Partial: only rows that can expire are indexed, so the sweep never scans the (large) never-expires majority.
CREATE INDEX IF NOT EXISTS idx_documents_tenant_source_expires ON documents (tenant_id, source, expires_at) WHERE expires_at IS NOT NULL;
