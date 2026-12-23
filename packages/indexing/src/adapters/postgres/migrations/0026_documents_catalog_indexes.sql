-- indexing/ owns this table (architecture rule 11). Supports DocumentCatalog (spec-agent-notes.md D7):
-- newest-first listing per (tenant, source), and the per-author prefix count/list on source_id.
-- text_pattern_ops is what lets `source_id LIKE 'prefix%'` use an index under a non-C collation.
CREATE INDEX IF NOT EXISTS idx_documents_tenant_source_updated ON documents (tenant_id, source, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_documents_tenant_source_sourceid_pattern ON documents (tenant_id, source, source_id text_pattern_ops);
