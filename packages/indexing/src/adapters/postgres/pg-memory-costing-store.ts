// Postgres implementation of BOTH `MemoryCostingResolver` and `MemoryCostingAdmin` over `memory_costing_settings`
// (spec-shared-memory.md P4-D1; architecture rule 11, indexing owns the table). Clones PgEnrichmentLayerConfigStore:
// same (pools, tenantResolver) shape, `withTenantScopedConnection`, one atomic upsert (no read-then-write), explicit
// `WHERE tenant_id`. Unlike that store, the upsert lists only the patched columns, so `null` can clear a nullable
// field while an unpatched column keeps its stored value (or the column default on first insert).

import type { TenantResolver } from "@knowhow/tenancy";

import {
  DEFAULT_MEMORY_COSTING,
  MemoryCostingValidationError,
  validateMemoryCostingPatch,
  type MemoryCostingPatch,
  type MemoryCostingSettings,
} from "../../domain/memory-costing.js";
import type { MemoryCostingAdmin, MemoryCostingResolver, MemoryCostingRunRecorder, MemoryCostingView } from "../../domain/ports.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

// Column names are a closed constant list, never caller input.
const COLUMN: Record<keyof MemoryCostingSettings, string> = {
  observationsEnabled: "observations_enabled",
  spendLimitMicroUsd: "spend_limit_micro_usd",
  period: "spend_period",
  perRunTokenCap: "per_run_token_cap",
  modelTier: "model_tier",
  groupingModelTier: "grouping_model_tier",
  beliefModelTier: "belief_model_tier",
  clusterSizeCap: "cluster_size_cap",
  minIntervalMinutes: "min_interval_minutes",
  defaultTtlDays: "default_note_ttl_days",
  llmConcurrency: "llm_concurrency",
  alertPct: "alert_percent",
};
const FIELDS = Object.keys(COLUMN) as (keyof MemoryCostingSettings)[];
const COLUMN_OF: ReadonlyMap<string, string> = new Map(Object.entries(COLUMN));
const RETURNING = [...FIELDS.map((f) => COLUMN[f]), "last_run_at", "last_stop_reason", "last_run_notes_processed"].join(", ");

const SELECT_SQL = `SELECT ${RETURNING} FROM memory_costing_settings WHERE tenant_id = $1`;
const RECORD_RUN_SQL = "UPDATE memory_costing_settings SET last_run_at = $2, last_stop_reason = $3, last_run_notes_processed = $4, updated_at = now() WHERE tenant_id = $1";
const RESET_SQL = "DELETE FROM memory_costing_settings WHERE tenant_id = $1";

type Row = Record<string, unknown>;

function toView(row: Row | undefined): MemoryCostingView {
  if (!row) {
    return { ...DEFAULT_MEMORY_COSTING, lastRunAt: null, lastStopReason: null, lastRunNotesProcessed: null, isDefault: true };
  }
  const cells = new Map(Object.entries(row));
  const out: Record<string, unknown> = {};
  for (const [f, col] of COLUMN_OF) {
    const v = cells.get(col);
    out[f] = f === "spendLimitMicroUsd" && v !== null ? Number(v) : v; // BIGINT arrives as a string
  }
  const at = row.last_run_at;
  return {
    ...(out as unknown as MemoryCostingSettings),
    lastRunAt: at instanceof Date ? at.toISOString() : (at as string | null),
    lastStopReason: row.last_stop_reason as string | null,
    lastRunNotesProcessed: row.last_run_notes_processed as number | null,
    isDefault: false,
  };
}

const settingsOf = (v: MemoryCostingView): MemoryCostingSettings =>
  Object.fromEntries(FIELDS.map((f) => [f, v[f]])) as unknown as MemoryCostingSettings;

export class PgMemoryCostingStore implements MemoryCostingResolver, MemoryCostingAdmin, MemoryCostingRunRecorder {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
    private readonly onResolveError?: (err: unknown) => void,
  ) {}

  async resolve(tenantId: string): Promise<MemoryCostingSettings> {
    try {
      return settingsOf(await this.get(tenantId));
    } catch (err) {
      this.onResolveError?.(err); // fail open: defaults keep observations off
      return { ...DEFAULT_MEMORY_COSTING };
    }
  }

  async get(tenantId: string): Promise<MemoryCostingView> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<Row>(SELECT_SQL, [tenantId]);
      return toView(rows[0]);
    });
  }

  async set(tenantId: string, patch: MemoryCostingPatch): Promise<MemoryCostingView> {
    const v = validateMemoryCostingPatch(patch);
    if (!v.ok) throw new MemoryCostingValidationError(v.errors);
    const sets = Object.entries(v.patch).flatMap(([k, val]) => {
      const col = COLUMN_OF.get(k);
      return col === undefined || val === undefined ? [] : [{ col, val }];
    });
    const cols = sets.map((s) => s.col);
    const sql = `
      INSERT INTO memory_costing_settings (tenant_id, ${cols.join(", ")})
      VALUES ($1, ${sets.map((_, i) => `$${i + 2}`).join(", ")})
      ON CONFLICT (tenant_id) DO UPDATE SET ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(", ")}, updated_at = now()
      RETURNING ${RETURNING}`;
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<Row>(sql, [tenantId, ...sets.map((s) => s.val)]);
      return toView(rows[0]);
    });
  }

  async recordRun(tenantId: string, run: { at: Date; stopReason: string; notesProcessed: number }): Promise<void> {
    if (!/^[a-z][a-z_]{0,39}$/.test(run.stopReason) || !Number.isSafeInteger(run.notesProcessed) || run.notesProcessed < 0) {
      throw new MemoryCostingValidationError([{ field: "run", reason: "invalid" }]);
    }
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      await client.query(RECORD_RUN_SQL, [tenantId, run.at, run.stopReason, run.notesProcessed]);
    });
  }

  async reset(tenantId: string): Promise<MemoryCostingView> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      await client.query(RESET_SQL, [tenantId]);
      return toView(undefined);
    });
  }
}
