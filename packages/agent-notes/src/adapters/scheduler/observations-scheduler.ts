// Interval driver for ObserveNotes (spec-shared-memory.md Phase 5). Same shape as ExpiryScheduler: sequential per
// tenant, never two overlapping ticks, a tenant's failure never stops the rest. Tenants come from an injected narrow
// port. No timer exists until start() is called, so a flag-off composition root simply never starts it.
import type { NotesLogger } from "../../app/config.js";
import type { ObserveOutcome } from "../../app/observe-notes.js";

export interface ScheduledObservationsTick {
  cancel(): void;
}
/** Production default is `nodeObservationsIntervalTick`; tests inject their own so no real timer runs. */
// eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
export type ScheduleObservationsTick = (callback: () => void, intervalMs: number) => ScheduledObservationsTick;

export const nodeObservationsIntervalTick: ScheduleObservationsTick = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  handle.unref(); // a pending run must never keep the process alive
  return { cancel: () => { clearInterval(handle); } };
};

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
  private handle: ScheduledObservationsTick | null = null;
  private tickInFlight = false;

  constructor(private readonly options: ObservationsScheduleOptions) {}

  /** Idempotent. */
  start(): void {
    if (this.handle) return;
    this.handle = (this.options.scheduleTick ?? nodeObservationsIntervalTick)(() => void this.tick(), this.options.intervalMs);
  }

  /** Idempotent. */
  stop(): void {
    this.handle?.cancel();
    this.handle = null;
  }

  /** One tick, awaitable for tests. A tick that finds another in flight is skipped, not queued. */
  async tick(): Promise<void> {
    const m = this.options.metrics;
    if (this.tickInFlight) {
      m?.observationsTick("skipped_overlap"); // no heartbeat: a wedged tick stays visible as a stale timestamp
      return;
    }
    this.tickInFlight = true;
    const clock = this.options.clock ?? Date.now;
    const started = clock();
    const nowSeconds = () => Math.floor((this.options.now?.() ?? new Date()).getTime() / 1000);
    try {
      let tenantIds: readonly string[];
      try {
        tenantIds = await this.options.listActiveTenantIds();
      } catch (error) {
        m?.observationsTickError("list");
        this.options.onListError?.(error);
        m?.observationsTick("list_failed");
        m?.observationsLastTick(nowSeconds());
        return;
      }
      let written = 0;
      let deleted = 0;
      let budgetStopped = 0;
      for (const tenantId of tenantIds) {
        try {
          const r = await this.options.observe.execute({ tenantId });
          written += r.written;
          deleted += r.deleted;
          if (r.outcome === "budget_stopped") budgetStopped++;
        } catch (error) {
          m?.observationsTickError("tenant");
          this.options.onTenantError?.(tenantId, error);
        }
      }
      m?.observationsTick("ok");
      m?.observationsLastTick(nowSeconds());
      const durationMs = clock() - started;
      m?.observationsTickShape?.(durationMs / 1000, tenantIds.length);
      this.options.logger?.info("agent_notes.observations_tick", { tenants: tenantIds.length, written_total: written, deleted_total: deleted, budget_stopped_tenants: budgetStopped, duration_ms: durationMs });
    } finally {
      this.tickInFlight = false;
    }
  }
}
