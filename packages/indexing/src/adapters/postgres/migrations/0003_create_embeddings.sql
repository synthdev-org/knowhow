-- indexing/ owns this table (architecture rule 11). One unified table for
-- every embeddable artifact type (chunk/proposition/summary/community) so a
-- single HNSW index covers every layer in one scan (spec-indexing.md "Data
-- model"). This phase writes only `source_type='chunk'` rows — the column
-- stays full-width so Phase 5 needs no migration to start using the other
-- values (plan-phase-2.md "embeddings"). `source_id` is polymorphic and
-- deliberately carries no FK (it may point at chunks, propositions,
-- summaries, or communities depending on `source_type`).

CREATE TABLE embeddings (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,
  source_type TEXT NOT NULL,             -- 'chunk' | 'proposition' | 'summary' | 'community'
  source_id   UUID NOT NULL,             -- polymorphic, no FK
  embedding   vector(384) NOT NULL,
  model       TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE embeddings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON embeddings
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_embeddings_hnsw
  ON embeddings USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX idx_embeddings_type   ON embeddings (source_type);
CREATE INDEX idx_embeddings_tenant ON embeddings (tenant_id);
