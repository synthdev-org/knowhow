-- indexing/ owns this table (architecture rule 11). Layer 2
-- (plan-phase-5.md "Layer 2 — Propositions"; spec-indexing.md "Data model").
-- One row per atomic, coreference-resolved statement extracted from a
-- chunk's content. `chunk_id`/`document_id` are REAL FKs (unlike the
-- polymorphic `embeddings`/`fact_context` tables) so re-ingestion cleanup and
-- deletion cascade automatically: deleting a chunk (Phase 2's ordered
-- re-ingestion cleanup, or a real DeleteDocument-driven cascade from
-- `documents`) removes its propositions with no explicit DELETE needed here.

CREATE TABLE propositions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,
  chunk_id    UUID NOT NULL REFERENCES chunks (id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  content     TEXT NOT NULL,             -- atomic, coreference-resolved factual statement
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE propositions ENABLE ROW LEVEL SECURITY;
ALTER TABLE propositions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON propositions
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_propositions_chunk    ON propositions (chunk_id);
CREATE INDEX idx_propositions_document ON propositions (document_id);
CREATE INDEX idx_propositions_tenant   ON propositions (tenant_id);
