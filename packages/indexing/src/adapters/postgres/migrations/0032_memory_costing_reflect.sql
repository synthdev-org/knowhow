-- Reflect (`knowhow_reflect`) consent, budget and rate limit on the per-tenant memory settings row
-- (plan-memory-reflect.md Phase 2, spec-shared-memory.md RF-D5). reflect_enabled defaults false: a tenant must opt in
-- before any note (private, org or group) is sent to the configured LLM provider. Same table, same owner (rule 11).
-- Idempotent; the table's RLS policy already covers the columns.
ALTER TABLE memory_costing_settings ADD COLUMN IF NOT EXISTS reflect_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE memory_costing_settings ADD COLUMN IF NOT EXISTS reflect_spend_limit_micro_usd BIGINT
  CHECK (reflect_spend_limit_micro_usd IS NULL OR reflect_spend_limit_micro_usd >= 0);
ALTER TABLE memory_costing_settings ADD COLUMN IF NOT EXISTS reflect_member_rate_per_min INTEGER NOT NULL DEFAULT 6
  CHECK (reflect_member_rate_per_min BETWEEN 1 AND 600);
