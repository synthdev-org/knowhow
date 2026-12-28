-- connectors/runtime/ owns connector_push_inbox (architecture rule 11).
-- plan-agent-memory.md P3-3 (note expiry): carry the producer's expires_at through the inbox to
-- indexing, which stores it on documents (0028). Expand-only: nullable, no default, no rewrite;
-- NULL means "never expires" (every webhook row and every non-note row).
ALTER TABLE connector_push_inbox ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
