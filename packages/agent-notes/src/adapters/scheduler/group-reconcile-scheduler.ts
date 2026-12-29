// Interval driver for ReconcileGroupNotes (plan-memory-groups.md G3). Same shape as the expiry scheduler (shared TenantTickDriver):
// sequential per tenant, never two overlapping ticks, a tenant's failure never stops the rest. It carries each tenant's resume cursor
// between ticks (in memory: a restart simply starts over, the job is idempotent). No business logic here.
import type { NotesLogger } from "../../app/config.js";
import type { ReconcileInput, ReconcileOutcome } from "../../app/reconcile-group-notes.js";
import { noopGroupReconcileMetrics, type GroupReconcileMetrics } from "../../domain/notes-metrics.js";
import { nodeIntervalTick, TenantTickDriver, type ScheduleTick } from "./tenant-tick-driver.js";

export type ScheduleReconcileTick = ScheduleTick;
export const nodeReconcileIntervalTick: ScheduleReconcileTick = nodeIntervalTick;

export interface GroupReconcileScheduleOptions {
  readonly intervalMs: number;
  /** Max notes reverted per tenant per tick. */
  readonly batch: number;
  readonly listActiveTenantIds: () => Promise<readonly string[]>;
  readonly reconcile: { execute(input: ReconcileInput): Promise<ReconcileOutcome> }; // eslint-disable-line no-unused-vars
  readonly metrics?: Pick<GroupReconcileMetrics, "tick" | "lastTick">;
  readonly logger?: NotesLogger;
  readonly clock?: () => number;
  readonly now?: () => Date;
  readonly scheduleTick?: ScheduleReconcileTick;
  readonly onTenantError?: (tenantId: string, error: unknown) => void; // eslint-disable-line no-unused-vars
  readonly onListError?: (error: unknown) => void; // eslint-disable-line no-unused-vars
}

export class GroupReconcileScheduler {
  private readonly driver: TenantTickDriver<ReconcileOutcome>;
  /** Resume point per tenant, bounded by the tenant count; deleted once a pass completes. */
  private readonly cursors = new Map<string, string>();

  constructor(options: GroupReconcileScheduleOptions) {
    const metrics = options.metrics ?? noopGroupReconcileMetrics;
    const nowSeconds = (): number => Math.floor((options.now?.() ?? new Date()).getTime() / 1000);
    this.driver = new TenantTickDriver<ReconcileOutcome>({
      intervalMs: options.intervalMs,
      scheduleTick: options.scheduleTick,
      clock: options.clock,
      listActiveTenantIds: options.listActiveTenantIds,
      runTenant: async (tenantId) => {
        const cursor = this.cursors.get(tenantId);
        const out = await options.reconcile.execute({ tenantId, batch: options.batch, ...(cursor !== undefined && { cursor }) });
        if (out.cursor === undefined) this.cursors.delete(tenantId);
        else this.cursors.set(tenantId, out.cursor);
        return out;
      },
      onOverlap: () => {
        metrics.tick("skipped_overlap");
      },
      onListFailed: (error) => {
        options.onListError?.(error);
        metrics.tick("list_failed");
        metrics.lastTick(nowSeconds());
      },
      onTenantFailed: (tenantId, error) => {
        options.onTenantError?.(tenantId, error);
      },
      onDone: (results, tenants, durationMs) => {
        metrics.tick("ok");
        metrics.lastTick(nowSeconds());
        const reverted = results.reduce((n, r) => n + r.reverted, 0);
        if (reverted > 0) options.logger?.info("agent_notes.group_reconcile_tick", { tenants, reverted_total: reverted, duration_ms: durationMs });
      },
    });
  }

  start(): void {
    this.driver.start();
  }
  stop(): void {
    this.driver.stop();
  }
  /** One tick, awaitable for tests. */
  tick(): Promise<void> {
    return this.driver.tick();
  }
}
