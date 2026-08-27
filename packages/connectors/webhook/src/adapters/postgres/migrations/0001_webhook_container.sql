-- connectors/webhook/ owns exactly this table (architecture rule 11 — one
-- module, one data owner). Reproduced verbatim from spec-webhook-connector.md's
-- "Container config — DB-backed, management-plane-managed" SQL block.
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template — same ENABLE/FORCE
-- shape and the same `tenant_isolation` policy name as `connector_sync_state`/
-- `connector_push_inbox` (connectors-runtime) and `identity.webhook_token`
-- (identity/). `connectors/webhook` has no module-graph edge to `tenancy/`
-- (tools/module-graph.json: "connectors-webhook" depends only on
-- "connectors-runtime" and "identity") — this table is pinned to the
-- composition root's one fixed default connection pool (the same "pinned to
-- default pool" reasoning identity.api_key/accounts's own tables use, not the
-- db_target-routed pattern connector_sync_state/connector_push_inbox use), so
-- there is no db_target to route through and no tenancy/ dependency needed to
-- express it (see adapters/postgres/tenant-scoped.ts's own header comment).
--
-- `FORCE` is required, not optional — Postgres exempts the table owner from
-- RLS by default (`pnpm run lint:schema` asserts every tenant_id table has
-- FORCE RLS).
--
-- No FK from tenant_id to tenancy.tenant(id) here — unlike
-- identity.webhook_token, connectors/webhook has no module-graph edge to
-- tenancy/'s schema at all (rule 11: cross-schema FKs are a cross-module
-- coupling connectors_sync_state's own migration deliberately avoids too).

CREATE TABLE webhook_container (
  tenant_id     UUID NOT NULL,             -- +RLS, verbatim per spec-tenancy.md decision 1
  id            UUID NOT NULL DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL,             -- human label, shown in management UI
  field_mapping JSONB NOT NULL,            -- the dot-path mapping, validated at write time
  format        TEXT NOT NULL CHECK (format IN ('markdown','plaintext','html')),
  scopes        TEXT[] NOT NULL,           -- fact-context defaults, same contract as every
  trust_tier    INT NOT NULL,              -- other connector (spec-fact-context.md,
  sensitivity   TEXT NOT NULL,             -- "population at ingest")
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

ALTER TABLE webhook_container ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_container FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_container
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Every management-path statement (list/find/update/disable) filters on
-- tenant_id, same rationale as identity.api_key's own tenant_id index.
CREATE INDEX idx_webhook_container_tenant ON webhook_container (tenant_id);
