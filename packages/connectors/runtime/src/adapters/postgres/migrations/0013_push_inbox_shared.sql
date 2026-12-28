-- connectors/runtime/ owns connector_push_inbox (architecture rule 11).
-- spec-shared-memory.md Phase 2 (share stamping): carry shared_by / shared_at through the inbox to
-- indexing, which already stores them on documents. Expand-only: nullable, no default, no rewrite;
-- NULL means "never shared" (every webhook row and every private/legacy row).
ALTER TABLE connector_push_inbox ADD COLUMN IF NOT EXISTS shared_by TEXT;
ALTER TABLE connector_push_inbox ADD COLUMN IF NOT EXISTS shared_at TIMESTAMPTZ;
