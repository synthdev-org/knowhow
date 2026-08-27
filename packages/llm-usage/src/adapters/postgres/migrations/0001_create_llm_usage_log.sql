-- llm-usage/ owns this table (architecture rule 11 — one module, one data
-- owner). Reproduced faithfully from docs/specs/spec-llm-observability.md's
-- "Data model" section, all NOT NULL/DEFAULT/CHECK constraints carried
-- through, not abbreviated away.
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY — same
-- ENABLE/FORCE shape and the same `tenant_isolation` policy name
-- (packages/tenancy/src/adapters/postgres/rls-template.ts's
-- `tenantIsolationRlsDdl()`/`TENANT_ISOLATION_POLICY_NAME`). Migration files
-- are plain SQL (the migration runner just reads and executes the file text
-- — apps/server/src/bootstrap/migrate.ts), so this cannot literally `import`
-- that TypeScript helper at apply time; instead the DDL below is kept
-- byte-for-byte identical to what `tenantIsolationRlsDdl("llm_usage_log")`
-- produces, and rls-ddl.test.ts asserts that equality directly against the
-- exported helper so any future drift between the two copies fails a unit
-- test rather than going unnoticed.

CREATE TABLE llm_usage_log (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL,        -- server-injected via LlmCallContext, never caller-supplied
  provider              TEXT NOT NULL,        -- 'lm-studio' | 'bedrock' | 'vertex'
  model                 TEXT NOT NULL,
  host                  TEXT NOT NULL,
  call_site             TEXT NOT NULL,        -- CallSite value
  input_tokens          INT NOT NULL DEFAULT 0,
  output_tokens         INT NOT NULL DEFAULT 0,
  cached_input_tokens   INT,
  cost_usd              NUMERIC(12,6),        -- computed at write time; NULL if no pricing row covers
                                               -- this provider/model at created_at — absence of a
                                               -- price is not an error
  latency_ms            INT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('success', 'error')),
  error_type            TEXT CHECK (error_type IN ('timeout', 'rate_limited', 'malformed_json', 'provider_error')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE llm_usage_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_usage_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON llm_usage_log
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_llm_usage_tenant_time  ON llm_usage_log (tenant_id, created_at DESC);
CREATE INDEX idx_llm_usage_tenant_model ON llm_usage_log (tenant_id, provider, model);
CREATE INDEX idx_llm_usage_tenant_site  ON llm_usage_log (tenant_id, call_site);
