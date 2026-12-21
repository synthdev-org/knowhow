-- indexing/ owns this table (architecture rule 11). Supports IndexingActivityReader's recent-chunk
-- counts (spec-activity.md): `WHERE tenant_id = $1 AND created_at >= $2` without scanning the tenant's chunks.
CREATE INDEX IF NOT EXISTS idx_chunks_tenant_created_at ON chunks (tenant_id, created_at);
