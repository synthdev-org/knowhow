// Shared interval driver for the per-tenant background schedulers (expiry, observations). Sequential per tenant, never two
// overlapping ticks, a tenant's failure never stops the rest. No timer exists until start() is called. No business logic here.

export interface ScheduledTick {
  cancel(): void;
}
/** Production default is `nodeIntervalTick`; tests inject their own so no real timer runs. */
export type ScheduleTick = (callback: () => void, intervalMs: number) => ScheduledTick; // eslint-disable-line no-unused-vars

export const nodeIntervalTick: ScheduleTick = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  handle.unref(); // a pending tick must never keep the process alive
  return {
    cancel: () => {
      clearInterval(handle);
    },
  };
};

export interface TenantTickSteps<R> {
  readonly intervalMs: number;
  readonly scheduleTick?: ScheduleTick | undefined;
  readonly clock?: (() => number) | undefined;
  readonly listActiveTenantIds: () => Promise<readonly string[]>;
  /** Runs one tenant; a throw is routed to `onTenantFailed` and the sweep continues. */
  readonly runTenant: (tenantId: string) => Promise<R>; // eslint-disable-line no-unused-vars
  /** A tick found another in flight (no heartbeat: a wedged tick must stay visible as a stale timestamp). */
  readonly onOverlap: () => void;
  readonly onListFailed: (error: unknown) => void; // eslint-disable-line no-unused-vars
  readonly onTenantFailed: (tenantId: string, error: unknown) => void; // eslint-disable-line no-unused-vars
  /** Every tenant was attempted; `results` holds the successful ones only. */
  readonly onDone: (results: readonly R[], tenants: number, durationMs: number) => void; // eslint-disable-line no-unused-vars
}

export class TenantTickDriver<R> {
  private handle: ScheduledTick | null = null;
  private tickInFlight = false;

  constructor(private readonly steps: TenantTickSteps<R>) {}

  /** Idempotent. */
  start(): void {
    if (this.handle) return;
    this.handle = (this.steps.scheduleTick ?? nodeIntervalTick)(() => void this.tick(), this.steps.intervalMs);
  }

  /** Idempotent. */
  stop(): void {
    this.handle?.cancel();
    this.handle = null;
  }

  /** One tick, awaitable for tests. A tick that finds another in flight is skipped, not queued. */
  async tick(): Promise<void> {
    if (this.tickInFlight) {
      this.steps.onOverlap();
      return;
    }
    this.tickInFlight = true;
    const clock = this.steps.clock ?? Date.now;
    const started = clock();
    try {
      let tenantIds: readonly string[];
      try {
        tenantIds = await this.steps.listActiveTenantIds();
      } catch (error) {
        this.steps.onListFailed(error);
        return;
      }
      const results: R[] = [];
      for (const tenantId of tenantIds) {
        try {
          results.push(await this.steps.runTenant(tenantId));
        } catch (error) {
          this.steps.onTenantFailed(tenantId, error);
        }
      }
      this.steps.onDone(results, tenantIds.length, clock() - started);
    } finally {
      this.tickInFlight = false;
    }
  }
}
