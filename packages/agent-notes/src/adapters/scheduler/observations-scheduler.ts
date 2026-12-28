// Interval driver for ObserveNotes (spec-shared-memory.md Phase 5). Same shape as ExpiryScheduler (both ride
// TenantTickDriver): sequential per tenant, never two overlapping ticks, a tenant's failure never stops the rest. Tenants
// come from an injected narrow port. No timer exists until start() is called.
import type { NotesLogger } from "../../app/config.js";
import type { ObserveOutcome } from "../../app/observe-notes.js";
import { nodeIntervalTick, TenantTickDriver, type ScheduledTick, type ScheduleTick } from "./tenant-tick-driver.js";

export type ScheduledObservationsTick = ScheduledTick;
/** Production default is `nodeObservationsIntervalTick`; tests inject their own so no real timer runs. */
export type ScheduleObservationsTick = ScheduleTick;
export const nodeObservationsIntervalTick: ScheduleObservationsTick = nodeIntervalTick;

/** Closed-enum tick metrics (no tenant label). */
export interface ObservationsTickMetrics {
  observationsTick(outcome: "ok" | "skipped_overlap" | "list_failed"): void; // eslint-disable-line no-unused-vars
  observationsTickError(where: "list" | "tenant"): void; // eslint-disable-line no-unused-vars
  observationsLastTick(epochSeconds: number): void; // eslint-disable-line no-unused-vars
  /** Tick wall time and the tenants it walked, so headroom before `skipped_overlap` is visible. */
  observationsTickShape?(seconds: number, tenants: number): void; // eslint-disable-line no-unused-vars
}

export interface ObservationsScheduleOptions {
  readonly intervalMs: number;
  readonly listActiveTenantIds: () => Promise<readonly string[]>;
  readonly observe: { execute(input: { tenantId: string }): Promise<ObserveOutcome> }; // eslint-disable-line no-unused-vars
  readonly now?: () => Date;
  readonly metrics?: ObservationsTickMetrics;
  /** One INFO per tick (never per note). Default: silent. */
  readonly logger?: NotesLogger;
  readonly clock?: () => number;
  readonly scheduleTick?: ScheduleObservationsTick;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  readonly onTenantError?: (tenantId: string, error: unknown) => void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  readonly onListError?: (error: unknown) => void;
}

export class ObservationsScheduler {
  private readonly driver: TenantTickDriver<ObserveOutcome>;

  constructor(options: ObservationsScheduleOptions) {
    const m = options.metrics;
    const nowSeconds = () => Math.floor((options.now?.() ?? new Date()).getTime() / 1000);
    this.driver = new TenantTickDriver<ObserveOutcome>({
      intervalMs: options.intervalMs,
      scheduleTick: options.scheduleTick,
      clock: options.clock,
      listActiveTenantIds: options.listActiveTenantIds,
      runTenant: (tenantId) => options.observe.execute({ tenantId }),
      onOverlap: () => {
        m?.observationsTick("skipped_overlap");
      },
      onListFailed: (error) => {
        m?.observationsTickError("list");
        options.onListError?.(error);
        m?.observationsTick("list_failed");
        m?.observationsLastTick(nowSeconds());
      },
      onTenantFailed: (tenantId, error) => {
        m?.observationsTickError("tenant");
        options.onTenantError?.(tenantId, error);
      },
      onDone: (results, tenants, durationMs) => {
        m?.observationsTick("ok");
        m?.observationsLastTick(nowSeconds());
        m?.observationsTickShape?.(durationMs / 1000, tenants);
        const written = results.reduce((n, r) => n + r.written, 0);
        const deleted = results.reduce((n, r) => n + r.deleted, 0);
        const budgetStopped = results.filter((r) => r.outcome === "budget_stopped").length;
        options.logger?.info("agent_notes.observations_tick", { tenants, written_total: written, deleted_total: deleted, budget_stopped_tenants: budgetStopped, duration_ms: durationMs });
      },
    });
  }

  /** Idempotent. */
  start(): void {
    this.driver.start();
  }

  /** Idempotent. */
  stop(): void {
    this.driver.stop();
  }

  /** One tick, awaitable for tests. A tick that finds another in flight is skipped, not queued. */
  tick(): Promise<void> {
    return this.driver.tick();
  }
}
