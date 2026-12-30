// Composition of the per-tenant memory costing settings (plan-agent-memory.md Phase 4, P4-8). Always built (owner decision
// 2026-12-28: no flag); each tenant's own `observationsEnabled` setting is the opt-in. The BudgetGuard is exposed for the Phase 5 job.
import { MemoryCostingTtl } from "@knowhow/agent-notes";
import { GetMemoryCosting, GetMemoryCostingSpend, UpdateMemoryCosting } from "@knowhow/accounts";
import { PgMemoryCostingStore } from "@knowhow/indexing";
import { BudgetGuard, type UsageQuery, type UsageSummaryOpts, type UsageSummaryRow } from "@knowhow/llm-usage";
import type { TenantResolver } from "@knowhow/tenancy";
import type { Meter } from "@opentelemetry/api";

import type { AgentNotesConfig } from "../config/agent-notes.config.js";
import { createReflectPolicy, MemberRateLimiter } from "./compose-reflect.js";
import { createMemoryCostingInstruments, type CostingStoreOp, type MemoryCostingInstruments } from "./agent-notes-metrics.js";

type Pools = ConstructorParameters<typeof PgMemoryCostingStore>[0];

export interface MemoryCostingDeps {
  config: Pick<AgentNotesConfig, "expiryEnabled">;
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
  const sink = new Map([["info", console.info], ["warn", console.warn], ["error", console.error]]).get(level);
  sink?.call(console, event, fields);
};

export function composeMemoryCosting(deps: MemoryCostingDeps) {
  const instruments = createMemoryCostingInstruments(deps.meter);
  // resolve() fails open to the defaults (observations off, env TTL); surface the failure so a DB blip is not silent.
  const pg = new PgMemoryCostingStore(deps.pools, deps.tenantResolver, (error) => {
    instruments.storeCall("resolve", 0, true);
    log("warn")("memory_costing.resolve_failed", { errorClass: error instanceof Error ? error.name : "unknown" });
  });
  const store = instrumentStore(pg, instruments);
  const now = deps.now ?? (() => new Date());
  // eslint-disable-next-line no-console
  console.info("memory_costing.composed", { expiryEnabled: deps.config.expiryEnabled });
  const logger = { info: log("info"), warn: log("warn"), error: log("error") };
  return {
    /** Reflect's policy (consent, per-member rate, tenant budget; plan-memory-reflect.md Phase 2); handed to `Reflect` at the composition root. */
    reflectPolicy: createReflectPolicy({ settings: store, budgetGuard: new BudgetGuard(deps.usageQuery, now, instruments, "reflect", logger), limiter: new MemberRateLimiter(() => now().getTime()) }),
    store: pg,
    /** Phase 5 job: writes the read-only last-run fields. */
    runRecorder: pg,
    /** agent-notes' per-tenant default TTL seam; env stays the fallback inside RememberNote. */
    tenantNoteSettings: new MemoryCostingTtl(store),
    budgetGuard: new BudgetGuard(deps.usageQuery, now, instruments, "observations", logger),
    http: {
      metrics: instruments,
      logger: { warn: log("warn") },
      getMemoryCosting: new GetMemoryCosting({ memoryCostingAdmin: store }),
      updateMemoryCosting: new UpdateMemoryCosting({ memoryCostingAdmin: store, expiryEnabled: deps.config.expiryEnabled, auditLog: log("info"), settingsChanged: (field) => { instruments.settingsChanged(field); }, updated: () => { instruments.updated(); } }),
      getMemoryCostingSpend: new GetMemoryCostingSpend({ memoryCostingAdmin: store, usageSummary: deps.usageSummary, now, onUnpriced: () => { instruments.spendReadoutUnpriced(); } }),
    },
  };
}
