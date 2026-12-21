// Interval driver for RunConventions (plan Phase 4, A6): copies the shape of reconciliation/'s scheduler (in-flight tick guard,
// injected timer, a failure never escapes) rather than importing a sibling's adapter (architecture rules 5 and 6). Strictly
// sequential across tenants, and RunConventions is sequential across containers, so at most ONE run is in flight (the global
// bound). A tenant's failure never stops the next tenant; a failure of the tick itself (tenant enumeration) is counted.
// Tenants come from tenancy's `TenantLister`, restricted to the CONVENTIONS_TENANT_IDS allowlist. It contains no generation logic.
import type { TenantLister } from "@knowhow/tenancy";

import type { ScheduleTick } from "./reconcile-scheduler.js";
import { nodeIntervalTick } from "./reconcile-scheduler.js";

export interface GenerationSchedulerOptions {
  intervalMs: number;
  tenants: Pick<TenantLister, "listCreatedBefore">;
  /** CONVENTIONS_TENANT_IDS: only these tenants are ever visited. Empty = the tick does nothing. */
  tenantIds: readonly string[];
  runTenant: (tenantId: string) => Promise<unknown>;
  onTenantError?: (tenantId: string, error: unknown) => void;
  onTickFailed?: (error: unknown) => void;
  scheduleTick?: ScheduleTick;
  now?: () => Date;
}

export class GenerationScheduler {
  private handle: ReturnType<ScheduleTick> | null = null;
  private inFlight = false;

  constructor(private readonly options: GenerationSchedulerOptions) {}

  start(): void {
    if (this.handle !== null) return;
    this.handle = (this.options.scheduleTick ?? nodeIntervalTick)(() => void this.tick(), this.options.intervalMs);
  }

  stop(): void {
    this.handle?.cancel();
    this.handle = null;
  }

  /** Exposed so a test (and the first run at startup) can drive one tick directly. A tick that overlaps an in-flight one is skipped. */
  async tick(): Promise<void> {
    const { options } = this;
    if (this.inFlight || options.tenantIds.length === 0) return;
    this.inFlight = true;
    try {
      const now = (options.now ?? (() => new Date()))();
      const all = await options.tenants.listCreatedBefore(new Date(now.getTime() + 86_400_000));
      const allowed = new Set(options.tenantIds);
      for (const tenant of all) {
        if (!allowed.has(tenant.id)) continue;
        try {
          await options.runTenant(tenant.id);
        } catch (error) {
          options.onTenantError?.(tenant.id, error);
        }
      }
    } catch (error) {
      options.onTickFailed?.(error);
    } finally {
      this.inFlight = false;
    }
  }
}
