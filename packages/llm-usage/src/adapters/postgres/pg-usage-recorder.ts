// Postgres-backed `UsageRecorder` implementation (architecture rule 3 —
// adapters implement domain-owned ports; naming convention: `domain` defines
// `UsageRecorder`, this adapter package provides `PgUsageRecorder`).
//
// Accepts the tenant pool map + `TenantResolver` as constructor dependencies
// (docs/plans/plan-phase-1.md "2. llm-usage/" — "Accept the tenant pool map +
// TenantResolver as constructor dependencies (composition root supplies
// them) — do not construct your own DB connections", architecture rule 5).
//
// Cost computation lives HERE, not in the `RecordUsage` app use case — see
// app/record-usage.ts's doc comment for why. This is the only place with
// access to both the `llm_pricing` catalog and the pure `domain/pricing.ts`
// selection/computation functions; the frozen `UsageEntry` DTO carries no
// `costUsd` field for an upstream layer to have filled in already.

import type { TenantResolver } from "@knowhow/tenancy";

import { computeCostUsd, selectEffectivePricing, type PricingRow } from "../../domain/pricing.js";
import type { UsageEntry, UsageRecorder } from "../../domain/usage-recorder.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

interface PricingCatalogRow {
  provider: string;
  model: string;
  input_cost_per_1k: string;
  output_cost_per_1k: string;
  cached_input_cost_per_1k: string | null;
  effective_from: string;
}

const SELECT_PRICING_CANDIDATES_SQL = `
  SELECT provider, model, input_cost_per_1k, output_cost_per_1k,
         cached_input_cost_per_1k, effective_from
  FROM llm_pricing
  WHERE provider = $1 AND model = $2
`;

const INSERT_USAGE_LOG_SQL = `
  INSERT INTO llm_usage_log (
    tenant_id, provider, model, host, call_site,
    input_tokens, output_tokens, cached_input_tokens, cost_usd,
    latency_ms, status, error_type
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
`;

function toPricingRow(row: PricingCatalogRow): PricingRow {
  return {
    provider: row.provider,
    model: row.model,
    inputCostPer1k: Number(row.input_cost_per_1k),
    outputCostPer1k: Number(row.output_cost_per_1k),
    cachedInputCostPer1k:
      row.cached_input_cost_per_1k === null ? null : Number(row.cached_input_cost_per_1k),
    effectiveFrom: row.effective_from,
  };
}

export class PgUsageRecorder implements UsageRecorder {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async record(entry: UsageEntry): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, entry.tenantId, async (client) => {
      // Global catalog (no RLS, not tenant-scoped — spec-llm-observability.md
      // "Data model") — reading it inside the tenant-scoped transaction is
      // harmless (it isn't filtered by app.tenant_id either way) and avoids a
      // second connection acquisition.
      const { rows: pricingRows } = await client.query<PricingCatalogRow>(
        SELECT_PRICING_CANDIDATES_SQL,
        [entry.provider, entry.model],
      );
      const pricing = selectEffectivePricing(pricingRows.map(toPricingRow), new Date());
      const costUsd = computeCostUsd(pricing, entry.usage);

      await client.query(INSERT_USAGE_LOG_SQL, [
        entry.tenantId,
        entry.provider,
        entry.model,
        entry.host,
        entry.callSite,
        entry.usage.inputTokens,
        entry.usage.outputTokens,
        entry.usage.cachedInputTokens ?? null,
        costUsd,
        entry.latencyMs,
        entry.status,
        entry.errorType ?? null,
      ]);
    });
  }
}
