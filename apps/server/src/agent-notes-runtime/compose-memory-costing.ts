// Composition of the per-tenant memory costing settings (plan-agent-memory.md Phase 4, P4-8). Built only when
// OBSERVATIONS_ADMIN_ENABLED is on (it implies AGENT_NOTES_ENABLED, config load enforces that): flag off constructs
// nothing, so the settings table is never touched and the routes 404. The BudgetGuard is exposed for the Phase 5 job.
import { MemoryCostingTtl } from "@knowhow/agent-notes";
import { GetMemoryCosting, GetMemoryCostingSpend, UpdateMemoryCosting } from "@knowhow/accounts";
import { PgMemoryCostingStore } from "@knowhow/indexing";
import { BudgetGuard, type UsageQuery, type UsageSummaryOpts, type UsageSummaryRow } from "@knowhow/llm-usage";
import type { TenantResolver } from "@knowhow/tenancy";
import type { Meter } from "@opentelemetry/api";

import type { AgentNotesConfig } from "../config/agent-notes.config.js";
import { createMemoryCostingInstruments, type CostingStoreOp, type MemoryCostingInstruments } from "./agent-notes-metrics.js";

type Pools = ConstructorParameters<typeof PgMemoryCostingStore>[0];

export interface MemoryCostingDeps {
  config: Pick<AgentNotesConfig, "observationsAdminEnabled" | "expiryEnabled">;
  pools: Pools;
  tenantResolver: TenantResolver;
  usageQuery: Pick<UsageQuery, "summarize">;
  usageSummary: { execute(tenantId: string, opts: UsageSummaryOpts): Promise<UsageSummaryRow[]> };
  meter: Meter;
  now?: () => Date;
}

type StoreLike = Pick<PgMemoryCostingStore, "get" | "set" | "resolve">;

/** Times every settings-store call and counts failures by op; errors are rethrown unchanged. */
export function instrumentStore(store: StoreLike, instruments: Pick<MemoryCostingInstruments, "storeCall">, timer: () => number = () => performance.now()): StoreLike {
  const wrap = <A extends unknown[], R>(op: CostingStoreOp, fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    const t0 = timer();
    try {
      const r = await fn(...a);
      instruments.storeCall(op, (timer() - t0) / 1000, false);
      return r;
    } catch (error) {
      instruments.storeCall(op, (timer() - t0) / 1000, true);
      throw error;
    }
  };
  return { get: wrap("get", store.get.bind(store)), set: wrap("set", store.set.bind(store)), resolve: wrap("resolve", store.resolve.bind(store)) };
}

const log = (level: "info" | "warn" | "error") => (event: string, fields: Record<string, unknown>) => {
  // eslint-disable-next-line no-console
  console[level](event, fields);
};

export function composeMemoryCosting(deps: MemoryCostingDeps) {
  if (!deps.config.observationsAdminEnabled) {
    // eslint-disable-next-line no-console
    console.info("memory_costing.composed", { observationsAdminEnabled: false });
    return undefined;
  }
  const instruments = createMemoryCostingInstruments(deps.meter);
  // resolve() fails open to the defaults (observations off, env TTL); surface the failure so a DB blip is not silent.
  const pg = new PgMemoryCostingStore(deps.pools, deps.tenantResolver, (error) => {
    instruments.storeCall("resolve", 0, true);
    log("warn")("memory_costing.resolve_failed", { errorClass: error instanceof Error ? error.name : "unknown" });
  });
  const store = instrumentStore(pg, instruments);
  const now = deps.now ?? (() => new Date());
  // eslint-disable-next-line no-console
  console.info("memory_costing.composed", { observationsAdminEnabled: true, expiryEnabled: deps.config.expiryEnabled });
  return {
    store: pg,
    /** Phase 5 job: writes the read-only last-run fields. */
    runRecorder: pg,
    /** agent-notes' per-tenant default TTL seam; env stays the fallback inside RememberNote. */
    tenantNoteSettings: new MemoryCostingTtl(store),
    budgetGuard: new BudgetGuard(deps.usageQuery, now, instruments, "observations", { info: log("info"), warn: log("warn"), error: log("error") }),
    http: {
      metrics: instruments,
      logger: { warn: log("warn") },
      getMemoryCosting: new GetMemoryCosting({ memoryCostingAdmin: store }),
      updateMemoryCosting: new UpdateMemoryCosting({ memoryCostingAdmin: store, expiryEnabled: deps.config.expiryEnabled, auditLog: log("info"), settingsChanged: instruments.settingsChanged, updated: instruments.updated }),
      getMemoryCostingSpend: new GetMemoryCostingSpend({ memoryCostingAdmin: store, usageSummary: deps.usageSummary, now, onUnpriced: instruments.spendReadoutUnpriced }),
    },
  };
}
