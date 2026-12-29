// reconciliation/'s OWN interval-loop driver for ReconciliationSweep
// (spec-reconciliation.md decision 8, "Cadence": "Configured under
// reconciliation/'s own namespace (RECONCILIATION_SWEEP_INTERVAL,
// architecture rule 13), same 'each module owns its own loop' shape
// spec-modules.md's 'Background work' section already fixes for the four
// modules running periodic work"; "Composition root wiring": "reconciliation/'s
// own interval-loop, wired onto the same adapters/scheduler/ driver
// connectors/runtime/'s RunDueSyncs and connectors/webhook/'s
// DeliverPushEvents already use").
//
// Structurally identical to
// packages/indexing/src/adapters/scheduler/community-detection-scheduler.ts
// (this file's explicit template) — start, stop, tick once per elapsed
// interval, run ReconciliationSweep.execute once per configured tenant per
// tick, sequentially (never Promise.all — a slow/large tenant should not
// starve a pool other tenants' runs also need), never overlap two
// concurrent ticks, never let a per-tenant failure abort the rest of the
// tick.
//
// A SEPARATE hand-rolled implementation, NOT a shared/generic scheduler
// reused across modules — deliberately, per architecture rule 5/6 and the
// existing RAPTOR/community-detection precedent (community-detection-
// scheduler.ts's own header comment: "this package hand-rolls its OWN copy
// of this pattern rather than importing a sibling's ... a module must never
// reach back into another module's internals ... this applies just as much
// to a sibling module's adapter as to its domain"). Never imports
// connectors-runtime's IntervalScheduler for the same reason.
//
// Contains NO reconciliation business logic of its own — that belongs
// entirely to app/reconciliation-sweep.ts's ReconciliationSweep.

export interface ScheduledReconciliationTick {
  cancel(): void;
}

/** Schedules `callback` to run every `intervalMs`; returns a handle to
 * cancel it. Production default is `nodeReconciliationIntervalTick`
 * (below); tests inject their own to control exactly when `callback`
 * fires. */
export type ScheduleReconciliationTick = (callback: () => void, intervalMs: number) => ScheduledReconciliationTick;

/** The real, production `ScheduleReconciliationTick` — a thin wrapper over
 * `setInterval`/`clearInterval`. Never used directly in a test. */
export const nodeReconciliationIntervalTick: ScheduleReconciliationTick = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  return {
    cancel: () => {
      clearInterval(handle);
    },
  };
};

export interface ReconciliationRunner {
  execute(tenantID: string): Promise<unknown>;
}

export interface ReconciliationSchedulerOptions {
  /** How often to attempt a tick. */
  readonly intervalMs: number;
  /** Every tenant to run `ReconciliationSweep` for, on every tick — same
   * config-driven convention as `CommunityDetectionSchedulerOptions.tenantIds`
   * (tenancy/ has no "list all tenants" port to discover this itself). */
  readonly tenantIds: readonly string[];
  readonly runSweep: ReconciliationRunner;
  /** Injected so tests never depend on real timers (rule-testing rule 6).
   * Defaults to `nodeReconciliationIntervalTick` in production. */
  readonly scheduleTick?: ScheduleReconciliationTick;
  /** `ReconciliationSweep.execute` already degrades per-pair internally
   * (see that class's own doc comment) — this hook exists only so a
   * rejection this scheduler's own call site didn't anticipate (e.g. a
   * resolve-then-acquire failure for a genuinely unusable tenant, or a
   * `listFactIds` adapter error) never crashes the process or silently
   * vanishes, and never aborts the REST of the tick's tenants. */
  readonly onTenantError?: (tenantID: string, error: unknown) => void;
}

/**
 * Drives `ReconciliationSweep.execute(tenantID)` for every configured
 * tenant, on a fixed interval. No reconciliation business logic of its own
 * (see module doc) — start, stop, tick once per elapsed interval, never
 * overlap two concurrent ticks, one tenant's failure never aborts
 * another's.
 */
export class ReconciliationScheduler {
  private handle: ScheduledReconciliationTick | null = null;
  private tickInFlight = false;

  constructor(private readonly options: ReconciliationSchedulerOptions) {}

  /** Idempotent — calling `start()` while already started is a no-op. */
  start(): void {
    if (this.handle) {
      return;
    }
    const scheduleTick = this.options.scheduleTick ?? nodeReconciliationIntervalTick;
    this.handle = scheduleTick(() => {
      void this.tick();
    }, this.options.intervalMs);
  }

  /** Idempotent — calling `stop()` while already stopped is a no-op. */
  stop(): void {
    this.handle?.cancel();
    this.handle = null;
  }

  /**
   * Runs one tick now, exposed directly (not only via the injected
   * `scheduleTick`) so tests can await a tick's completion deterministically
   * instead of racing the fire-and-forget `void this.tick()` inside
   * `start()`'s callback.
   *
   * Serialization: if a tick is already in flight when another is
   * triggered, the new one is skipped rather than queued or run
   * concurrently — a full multi-tenant sweep can easily outrun
   * `intervalMs`; a skipped tick costs nothing but staleness until the next
   * one, and reconciliation is explicitly re-runnable (spec-reconciliation.md
   * "Reliability": "idempotent re-runs").
   *
   * Sequential per tenant (not `Promise.all`): every tenant shares the same
   * underlying connection pool map, so running every tenant's sweep
   * concurrently would risk pool exhaustion for no throughput benefit this
   * weekly-cadence batch job actually needs.
   */
  async tick(): Promise<void> {
    if (this.tickInFlight) {
      return;
    }
    this.tickInFlight = true;
    try {
      for (const tenantID of this.options.tenantIds) {
        try {
          await this.options.runSweep.execute(tenantID);
        } catch (error) {
          this.options.onTenantError?.(tenantID, error);
        }
      }
    } finally {
      this.tickInFlight = false;
    }
  }
}
