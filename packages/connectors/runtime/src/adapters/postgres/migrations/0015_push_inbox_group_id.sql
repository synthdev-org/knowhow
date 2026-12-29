-- connectors/runtime/ owns connector_push_inbox (architecture rule 11).
-- plan-memory-groups.md G2: carry a group note's group_id through the inbox to indexing. Expand-only: nullable,
-- no default, no rewrite; NULL for every org/private/webhook row. Re-checked against live membership at delivery.
ALTER TABLE connector_push_inbox ADD COLUMN IF NOT EXISTS group_id UUID;
