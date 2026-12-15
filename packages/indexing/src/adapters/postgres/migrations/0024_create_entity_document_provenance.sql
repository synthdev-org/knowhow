-- indexing/ owns this table (architecture rule 11). Durable entity -> document provenance
-- (docs/plans/plan-container-indexing-policy.md, Phase 3 Task 0 finding): entities are tenant-shared
-- and `entities.metadata.lastSeenDocumentId` is last-writer-wins, so it cannot answer "did any
-- flagged document contribute this entity?". One row per (entity, document) pair that ever wrote or
-- referenced the entity; written by the graph store, never overwritten. Additive/expand-only.
-- No FK on document_id and `llm_enrichment` is copied from the document at write time: entities are never
-- garbage-collected, so a deleted/renamed flagged document must keep excluding its entities (fail closed).
CREATE TABLE entity_documents (
  tenant_id   UUID NOT NULL,
  entity_id   UUID NOT NULL REFERENCES entities (id) ON DELETE CASCADE,
  document_id UUID NOT NULL,
  llm_enrichment BOOLEAN NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, entity_id, document_id)
);

ALTER TABLE entity_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE entity_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON entity_documents
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_entity_documents_document ON entity_documents (tenant_id, document_id);
