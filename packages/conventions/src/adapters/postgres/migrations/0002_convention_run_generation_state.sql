-- Phase 4 (deterministic scheduled generation): the baseline ShouldRegenerate compares against. Additive and nullable, so rows
-- written before this migration simply regenerate once. No policy change: convention_run keeps its tenant_isolation RLS.
--   source_hashes - path -> truncated content hash of the container's files at the last successful generation (jsonb)
--   generated_at  - when that generation ran (the 24 h window's clock)
ALTER TABLE convention_run ADD COLUMN IF NOT EXISTS source_hashes JSONB;
ALTER TABLE convention_run ADD COLUMN IF NOT EXISTS generated_at TIMESTAMPTZ;
