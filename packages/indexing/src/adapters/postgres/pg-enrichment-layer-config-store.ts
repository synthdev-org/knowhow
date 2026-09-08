// Postgres-backed implementation of BOTH `EnrichmentLayerConfigResolver` and
// `EnrichmentLayerConfigAdmin` (architecture rule 3 — domain defines the
// ports, this adapter package provides the concrete class). One class
// implementing both ports — same shared-table-different-consumer-shape
// convention `PgReconciliationSource`/`PgConflictAdmin` establish for
// `fact_conflicts`, except here it's ONE class rather than two separate
// files/classes, since both ports' methods are thin reads/writes over the
// SAME `enrichment_layer_config` table with no divergent transactional/
// failure-semantics needs the way a background sweep vs. an admin action
// have for fact_conflicts (docs/plans/plan-improve-code-indexing.md Phase 2's
// own instruction: "one adapter class... implementing both ports").
//
// Same (pools, tenantResolver) constructor shape and the same
// `withTenantScopedConnection` resolve-then-acquire helper every other
// Postgres adapter in this package already uses (pg-community-store.ts's own
// header comment names the convention explicitly) — no new pattern.

import type { TenantResolver } from "@knowhow/tenancy";

import { defaultEnrichmentLayerConfig, type EnrichmentLayerDefaults } from "../../domain/enrichment-layer-defaults.js";
import type { EnrichmentLayerConfigAdmin, EnrichmentLayerConfigResolver, EnrichmentLayerConfigView } from "../../domain/ports.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

const SELECT_CONFIG_SQL = `
  SELECT layer2_enabled, layer4_enabled
  FROM enrichment_layer_config
  WHERE tenant_id = $1 AND source = $2
`;

// Single atomic upsert — never a read-then-write. `$3`/`$4` are the caller's
// (possibly absent) requested values; `$5`/`$6` are the source-type default
// (computed in JS via defaultEnrichmentLayerConfig, never a literal in SQL).
// On INSERT (no existing row): COALESCE(requested, default) — an unspecified
// field materializes at the source-type default, matching what `resolve()`
// would have reported anyway had no row existed. On UPDATE (ON CONFLICT): the
// requested value wins when provided; otherwise the CURRENT stored value is
// kept via `enrichment_layer_config.layer2_enabled` — this is what makes a
// `set()` with only ONE field provided leave the other field's existing
// override untouched, and it is what makes two concurrent `set()` calls for
// different fields against the same (tenant_id, source) both land (Postgres
// serializes the single statement's row lock; there is no read-modify-write
// window in application code for a lost update to occur in).
const UPSERT_CONFIG_SQL = `
  INSERT INTO enrichment_layer_config (tenant_id, source, layer2_enabled, layer4_enabled)
  VALUES ($1, $2, COALESCE($3::boolean, $5::boolean), COALESCE($4::boolean, $6::boolean))
  ON CONFLICT (tenant_id, source) DO UPDATE SET
    layer2_enabled = COALESCE($3::boolean, enrichment_layer_config.layer2_enabled, $5::boolean),
    layer4_enabled = COALESCE($4::boolean, enrichment_layer_config.layer4_enabled, $6::boolean),
    updated_at = now()
  RETURNING layer2_enabled, layer4_enabled
`;

interface ConfigRow {
  layer2_enabled: boolean;
  layer4_enabled: boolean;
}

export class PgEnrichmentLayerConfigStore implements EnrichmentLayerConfigResolver, EnrichmentLayerConfigAdmin {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  // `language` — added (docs/plans/plan-code-ast-analysis.md Phase 3): only
  // the no-override-row branch reads it (threaded into
  // defaultEnrichmentLayerConfig); an explicit override row still applies
  // uniformly regardless of language (PRD Decision 8) — the row branch below
  // is otherwise unchanged.
  async resolve(tenantId: string, source: string, language?: string | null): Promise<EnrichmentLayerDefaults> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<ConfigRow>(SELECT_CONFIG_SQL, [tenantId, source]);
      const row = rows[0];
      if (!row) {
        return defaultEnrichmentLayerConfig(source, language);
      }
      return { layer2Enabled: row.layer2_enabled, layer4Enabled: row.layer4_enabled };
    });
  }

  async get(tenantId: string, source: string): Promise<EnrichmentLayerConfigView> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<ConfigRow>(SELECT_CONFIG_SQL, [tenantId, source]);
      const row = rows[0];
      if (!row) {
        const defaults = defaultEnrichmentLayerConfig(source);
        return {
          source,
          layer2Enabled: defaults.layer2Enabled,
          layer4Enabled: defaults.layer4Enabled,
          layer2IsDefault: true,
          layer4IsDefault: true,
        };
      }
      return {
        source,
        layer2Enabled: row.layer2_enabled,
        layer4Enabled: row.layer4_enabled,
        layer2IsDefault: false,
        layer4IsDefault: false,
      };
    });
  }

  async set(
    tenantId: string,
    source: string,
    input: { layer2Enabled?: boolean; layer4Enabled?: boolean },
  ): Promise<EnrichmentLayerConfigView> {
    const defaults = defaultEnrichmentLayerConfig(source);
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<ConfigRow>(UPSERT_CONFIG_SQL, [
        tenantId,
        source,
        input.layer2Enabled ?? null,
        input.layer4Enabled ?? null,
        defaults.layer2Enabled,
        defaults.layer4Enabled,
      ]);
      const row = rows[0]!;
      return {
        source,
        layer2Enabled: row.layer2_enabled,
        layer4Enabled: row.layer4_enabled,
        layer2IsDefault: false,
        layer4IsDefault: false,
      };
    });
  }
}
