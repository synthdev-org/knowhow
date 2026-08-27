-- indexing/ owns this table (architecture rule 11). spec-indexing.md "Data
-- model" core tables; plan-phase-2.md "chunks" section. `content` is the
-- raw, unmodified chunk text — never the Layer-1 prefixed string (that only
-- exists transiently in memory before embedding). `metadata` carries Layer
-- 1's parsed `summary`/`intent`/`questions` fields when enrichment succeeds
-- (empty object when degraded).

CREATE TABLE chunks (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,
  document_id   UUID NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  content       TEXT NOT NULL,
  chunk_index   INT  NOT NULL,
  token_count   INT,
  metadata      JSONB NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE chunks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chunks
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_chunks_document ON chunks (document_id);
CREATE INDEX idx_chunks_tenant   ON chunks (tenant_id);
