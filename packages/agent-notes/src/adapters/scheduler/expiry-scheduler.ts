// Interval driver for ExpireStaleNotes (spec-shared-memory.md Phase 3). Same shape as reconciliation's scheduler,
// hand-rolled here (rule 14): sequential per tenant, never two overlapping ticks, a tenant's failure never stops the
// rest. Tenants come from an injected narrow port; this module never imports tenancy/. No business logic here.
import type { NotesLogger } from "../../app/config.js";
import type { ExpireInput, ExpireOutcome } from "../../app/expire-stale-notes.js";
import { noopNotesMetrics, type NotesMetrics } from "../../domain/notes-metrics.js";
import { nodeIntervalTick, TenantTickDriver, type ScheduledTick, type ScheduleTick } from "./tenant-tick-driver.js";

export type ScheduledExpiryTick = ScheduledTick;
/** Production default is `nodeExpiryIntervalTick`; tests inject their own so no real timer runs. */
export type ScheduleExpiryTick = ScheduleTick;
export const nodeExpiryIntervalTick: ScheduleExpiryTick = nodeIntervalTick;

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
  private readonly driver: TenantTickDriver<ExpireOutcome>;

  constructor(options: ExpiryScheduleOptions) {
    const metrics = options.metrics ?? noopNotesMetrics;
    const nowSeconds = () => Math.floor((options.now?.() ?? new Date()).getTime() / 1000);
    this.driver = new TenantTickDriver<ExpireOutcome>({
      intervalMs: options.intervalMs,
      scheduleTick: options.scheduleTick,
      clock: options.clock,
      listActiveTenantIds: options.listActiveTenantIds,
      runTenant: (tenantId) => options.expire.execute({ tenantId, now: (options.now?.() ?? new Date()).toISOString(), batch: options.batch }),
      onOverlap: () => {
        metrics.expiryTick("skipped_overlap");
      },
      onListFailed: (error) => {
        metrics.expiryTickError("list");
        options.onListError?.(error);
        metrics.expiryTick("list_failed");
        metrics.expiryLastTick(nowSeconds());
      },
      onTenantFailed: (tenantId, error) => {
        metrics.expiryTickError("tenant");
        options.onTenantError?.(tenantId, error);
      },
      onDone: (results, tenants, durationMs) => {
        metrics.expiryTick("ok");
        metrics.expiryLastTick(nowSeconds());
        const expiredTotal = results.reduce((n, r) => n + r.expired.private + r.expired.org, 0);
        const failedTotal = results.reduce((n, r) => n + r.failed, 0);
        const deferredTenants = results.filter((r) => r.deferred).length;
        options.logger?.info("agent_notes.expire_tick", { tenants, expired_total: expiredTotal, failed_total: failedTotal, deferred_tenants: deferredTenants, duration_ms: durationMs });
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
