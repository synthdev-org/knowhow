-- Tenant kill switch for capture proposals (plan-memory-auto-capture.md Phase 3, D5): one more column on the per-tenant
-- memory settings row. true = members MAY opt in locally (the default, also for tenants with no row); false = the server
-- refuses `capture/` keys. No env flag. Idempotent; the table's RLS policy already covers the column.
ALTER TABLE memory_costing_settings ADD COLUMN IF NOT EXISTS capture_allowed BOOLEAN NOT NULL DEFAULT true;
