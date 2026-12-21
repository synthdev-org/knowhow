-- projects/ owns exactly these two tables (architecture rule 11). spec-projects.md "Data ownership".
--
-- Tenant-scoped with tenancy/'s canonical RLS template: ENABLE + FORCE (the owner is otherwise exempt;
-- `pnpm run lint:schema` asserts FORCE) and the `tenant_isolation` policy. Pinned to db_target-routed pools via
-- tenancy/'s TenantResolver, like llm_usage_log. No FK to tenancy.tenant (rule 11: no cross-module schema coupling).
--
-- A source's per-container policy override is NOT stored here: it lives in indexing/'s container_indexing_policy.
-- No secret is stored here either (Phase 7A adds sealed credentials in their own table).

CREATE TABLE project (
  tenant_id      UUID NOT NULL,
  id             UUID NOT NULL DEFAULT gen_random_uuid(),
  name           TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  -- project tier of Piece 1's policy contract; layer2/layer4 NULL = inherit from the next tier.
  llm_enrichment BOOLEAN NOT NULL,
  layer2_enabled BOOLEAN,
  layer4_enabled BOOLEAN,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

-- Name unique per tenant, case-insensitively: the arbiter of two concurrent creates.
CREATE UNIQUE INDEX uq_project_tenant_name ON project (tenant_id, lower(name));

ALTER TABLE project ENABLE ROW LEVEL SECURITY;
ALTER TABLE project FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE TABLE project_source (
  tenant_id     UUID NOT NULL,
  id            UUID NOT NULL DEFAULT gen_random_uuid(),
  project_id    UUID NOT NULL,
  source        TEXT NOT NULL,             -- source type, e.g. 'code'
  container_key TEXT NOT NULL,
  config        JSONB NOT NULL,            -- source-specific, canonicalised by the descriptor; never a secret
  scopes        TEXT[] NOT NULL,           -- fact-context defaults (spec-fact-context.md "population at ingest")
  trust_tier    INT NOT NULL CHECK (trust_tier IN (1,2,3)),
  sensitivity   TEXT NOT NULL CHECK (sensitivity IN ('public','internal','restricted','confidential')),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES project (tenant_id, id) ON DELETE CASCADE,
  -- A container key is unique per (tenant, source) across ALL projects: the runtime resolves containers by it.
  CONSTRAINT uq_project_source_container UNIQUE (tenant_id, source, container_key)
);

ALTER TABLE project_source ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_source FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_source
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_project_source_project ON project_source (tenant_id, project_id);
