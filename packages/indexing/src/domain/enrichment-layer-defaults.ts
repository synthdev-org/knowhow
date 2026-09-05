// Pure domain function (architecture rule 3 — domain logic, no I/O).
// spec-indexing.md's Amended "Indexing layers" note (plan-improve-code-
// indexing.md Phase 1/2): the source-type default table for the new
// per-tenant, per-source Layer 2/4 override. `code` is the only source that
// defaults to disabled — every other source keeps today's always-on
// behavior unchanged. `EnrichmentLayerConfigResolver`
// (domain/ports.ts) falls back to this when no override row exists in
// `enrichment_layer_config` (migrations/0016).

export interface EnrichmentLayerDefaults {
  layer2Enabled: boolean;
  layer4Enabled: boolean;
}

/** source-type default table (spec-indexing.md Amended, Phase 1 above).
 * `code` is the only source that defaults to disabled — every other
 * source keeps today's always-on behavior unchanged. */
export function defaultEnrichmentLayerConfig(source: string): EnrichmentLayerDefaults {
  if (source === "code") {
    return { layer2Enabled: false, layer4Enabled: false };
  }
  return { layer2Enabled: true, layer4Enabled: true };
}
