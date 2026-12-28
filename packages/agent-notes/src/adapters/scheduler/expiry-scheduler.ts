// Interval driver for ExpireStaleNotes (spec-shared-memory.md Phase 3). Same shape as reconciliation's scheduler,
// hand-rolled here (rule 14): sequential per tenant, never two overlapping ticks, a tenant's failure never stops the
// rest. Tenants come from an injected narrow port; this module never imports tenancy/. No business logic here.
import type { NotesLogger } from "../../app/config.js";
import type { ExpireInput, ExpireOutcome } from "../../app/expire-stale-notes.js";
import { noopNotesMetrics, type NotesMetrics } from "../../domain/notes-metrics.js";

export interface ScheduledExpiryTick {
  cancel(): void;
}
/** Production default is `nodeExpiryIntervalTick`; tests inject their own so no real timer runs. */
// eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
export type ScheduleExpiryTick = (callback: () => void, intervalMs: number) => ScheduledExpiryTick;

export const nodeExpiryIntervalTick: ScheduleExpiryTick = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  handle.unref(); // a pending sweep must never keep the process alive
  return { cancel: () => { clearInterval(handle); } };
};

export interface ExpiryScheduleOptions {
  readonly intervalMs: number;
  /** Max deletes queued per tenant per tick. */
  readonly batch: number;
  /** Tenants to sweep this tick (the composition root adapts tenancy's lister to this). */
  readonly listActiveTenantIds: () => Promise<readonly string[]>;
  readonly expire: { execute(input: ExpireInput): Promise<ExpireOutcome> }; // eslint-disable-line no-unused-vars
  readonly now?: () => Date;
  /** Tick counters, tick-error counters and the heartbeat. Default: noop. */
  readonly metrics?: Pick<NotesMetrics, "expiryTick" | "expiryTickError" | "expiryLastTick">;
  /** One INFO per tick (never per note). Default: silent. */
  readonly logger?: NotesLogger;
  /** Monotonic-enough ms clock for the tick duration. */
  readonly clock?: () => number;
  readonly scheduleTick?: ScheduleExpiryTick;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  readonly onTenantError?: (tenantId: string, error: unknown) => void;
  /** Listing the tenants failed: the tick is skipped, the next one retries. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  readonly onListError?: (error: unknown) => void;
}

export class ExpiryScheduler {
  private handle: ScheduledExpiryTick | null = null;
  private tickInFlight = false;

  constructor(private readonly options: ExpiryScheduleOptions) {}

  /** Idempotent. */
  start(): void {
    if (this.handle) return;
    this.handle = (this.options.scheduleTick ?? nodeExpiryIntervalTick)(() => void this.tick(), this.options.intervalMs);
  }

  /** Idempotent. */
  stop(): void {
    this.handle?.cancel();
    this.handle = null;
  }

  /** Sequential per tenant; a tenant's failure is counted and reported, never thrown. */
  private async sweepTenants(tenantIds: readonly string[], metrics: Pick<NotesMetrics, "expiryTickError">): Promise<{ expiredTotal: number; failedTotal: number; deferredTenants: number }> {
    const totals = { expiredTotal: 0, failedTotal: 0, deferredTenants: 0 };
    for (const tenantId of tenantIds) {
      try {
        const r = await this.options.expire.execute({ tenantId, now: (this.options.now?.() ?? new Date()).toISOString(), batch: this.options.batch });
        totals.expiredTotal += r.expired.private + r.expired.org;
        totals.failedTotal += r.failed;
        if (r.deferred) totals.deferredTenants++;
      } catch (error) {
        metrics.expiryTickError("tenant");
        this.options.onTenantError?.(tenantId, error);
      }
    }
    return totals;
  }

  /** One tick, awaitable for tests. A tick that finds another in flight is skipped, not queued. */
  async tick(): Promise<void> {
    const metrics = this.options.metrics ?? noopNotesMetrics;
    if (this.tickInFlight) {
      // No heartbeat: a wedged tick must stay visible as a stale timestamp.
      metrics.expiryTick("skipped_overlap");
      return;
    }
    this.tickInFlight = true;
    const clock = this.options.clock ?? Date.now;
    const started = clock();
    try {
      let tenantIds: readonly string[];
      try {
        tenantIds = await this.options.listActiveTenantIds();
      } catch (error) {
        metrics.expiryTickError("list");
        this.options.onListError?.(error);
        metrics.expiryTick("list_failed");
        metrics.expiryLastTick(Math.floor((this.options.now?.() ?? new Date()).getTime() / 1000));
        return;
      }
      const { expiredTotal, failedTotal, deferredTenants } = await this.sweepTenants(tenantIds, metrics);
      metrics.expiryTick("ok");
      metrics.expiryLastTick(Math.floor((this.options.now?.() ?? new Date()).getTime() / 1000));
      this.options.logger?.info("agent_notes.expire_tick", { tenants: tenantIds.length, expired_total: expiredTotal, failed_total: failedTotal, deferred_tenants: deferredTenants, duration_ms: clock() - started });
    } finally {
      this.tickInFlight = false;
    }
  }
}
