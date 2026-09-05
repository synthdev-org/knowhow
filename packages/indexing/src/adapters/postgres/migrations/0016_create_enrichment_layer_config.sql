-- indexing/ owns this table (architecture rule 11). One row per tenant+source
-- ONLY when an admin has explicitly saved an override — absence means
-- "inherit the source-type default" (defaultEnrichmentLayerConfig below),
-- not "explicitly disabled". This lets a future "reset to default" action
-- be a plain DELETE, and keeps the resolver a two-step lookup (row exists?
-- use it : compute the default).
CREATE TABLE enrichment_layer_config (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL,
  source         TEXT NOT NULL,          -- opaque, same as documents.source — no CHECK/enum
  layer2_enabled BOOLEAN NOT NULL,
  layer4_enabled BOOLEAN NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, source)
);

ALTER TABLE enrichment_layer_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE enrichment_layer_config FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON enrichment_layer_config
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_enrichment_layer_config_tenant ON enrichment_layer_config (tenant_id);
