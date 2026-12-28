-- indexing/ owns this table (architecture rule 11; spec-shared-memory.md P4-D1). One row per tenant, written only
-- when an admin saves a setting: absence means "defaults" (observations off, no limit), so a reset is a plain DELETE
-- and no backfill is needed. Money is integer micro-USD (P4-D3). The last_run_* columns are read-only in the admin
-- API and written only by the Phase 5 job (P4-D5).
CREATE TABLE IF NOT EXISTS memory_costing_settings (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID NOT NULL UNIQUE,
  observations_enabled     BOOLEAN NOT NULL DEFAULT false,
  spend_limit_micro_usd    BIGINT CHECK (spend_limit_micro_usd IS NULL OR spend_limit_micro_usd >= 0),
  spend_period             TEXT NOT NULL DEFAULT 'monthly' CHECK (spend_period IN ('daily', 'monthly')),
  per_run_token_cap        INTEGER CHECK (per_run_token_cap IS NULL OR per_run_token_cap BETWEEN 1 AND 100000000),
  model_tier               TEXT NOT NULL DEFAULT 'indexing' CHECK (model_tier IN ('general', 'indexing')),
  grouping_model_tier      TEXT CHECK (grouping_model_tier IS NULL OR grouping_model_tier IN ('general', 'indexing')),
  belief_model_tier        TEXT CHECK (belief_model_tier IS NULL OR belief_model_tier IN ('general', 'indexing')),
  cluster_size_cap         INTEGER NOT NULL DEFAULT 20 CHECK (cluster_size_cap BETWEEN 2 AND 200),
  min_interval_minutes     INTEGER NOT NULL DEFAULT 1440 CHECK (min_interval_minutes BETWEEN 1 AND 525600),
  default_note_ttl_days    INTEGER CHECK (default_note_ttl_days IS NULL OR default_note_ttl_days BETWEEN 1 AND 3650),
  llm_concurrency          INTEGER NOT NULL DEFAULT 1 CHECK (llm_concurrency BETWEEN 1 AND 16),
  alert_percent            INTEGER CHECK (alert_percent IS NULL OR alert_percent BETWEEN 1 AND 99),
  last_run_at              TIMESTAMPTZ,
  last_stop_reason         TEXT,
  last_run_notes_processed INTEGER CHECK (last_run_notes_processed IS NULL OR last_run_notes_processed >= 0),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

DROP POLICY IF EXISTS tenant_isolation ON memory_costing_settings;
ALTER TABLE memory_costing_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_costing_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memory_costing_settings
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
