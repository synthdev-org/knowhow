// indexing/'s OWN interval-loop driver for the RAPTOR batch job (Layer 3,
// plan-phase-5.md "Layer 3 — RAPTOR summaries": "its own loop, its own
// config"; spec-modules.md "Background work" — "There is deliberately no
// shared scheduler/job module: each module owns its own loop ... wired at
// the composition root, so extracting any one of them carries its
// scheduling along instead of leaving half a scheduler behind").
//
// Structurally the SAME pattern as
// packages/connectors/runtime/src/adapters/scheduler/interval-scheduler.ts
// (injectable tick-scheduling function so tests never depend on real
// timers — rule-testing rule 6), but a SEPARATE implementation, not an
// import of that file: architecture rule 5 ("a module must never reach back
// into another module's internals" — this applies just as much to a sibling
// module's adapter as to its domain) and the explicit no-shared-scheduler
// decision above both mean indexing/ hand-rolls its own copy rather than
// depending on connectors/runtime/ for this.
//
// Contains NO RAPTOR business logic of its own — that belongs entirely to
// `BuildRaptorTree` (app/build-raptor-tree.ts). This class's only job is:
// start, stop, tick once per elapsed interval, run `BuildRaptorTree.execute`
// once per configured tenant per tick (sequentially — a slow/large tenant
// should not starve a pool other tenants' runs also need), never let a
// per-tenant failure abort the rest of the tick, never overlap two
// concurrent ticks.

export interface ScheduledTick {
  cancel(): void;
}

/** Schedules `callback` to run every `intervalMs`; returns a handle to
 * cancel it. Production default is `nodeIntervalTick` (below); tests inject
 * their own to control exactly when `callback` fires. */
export type ScheduleTick = (callback: () => void, intervalMs: number) => ScheduledTick;

/** The real, production `ScheduleTick` — a thin wrapper over
 * `setInterval`/`clearInterval`. Never used directly in a test. */
export const nodeIntervalTick: ScheduleTick = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  return {
    cancel: () => clearInterval(handle),
  };
};

export interface RaptorTreeBuilder {
  execute(tenantID: string): Promise<unknown>;
}

export interface RaptorSchedulerOptions {
  /** How often to attempt a tick. */
  readonly intervalMs: number;
  /** Every tenant to run `BuildRaptorTree` for, on every tick — RAPTOR has
   * no "list all tenants" port to discover this itself (tenancy/ is a
   * shared, RLS-isolated schema with no such enumeration capability by
   * design — spec-tenancy.md); this is a config-driven list, the same
   * convention connector instances already use for their own `tenantId`
   * (apps/server/src/config/connectors.config.ts). */
  readonly tenantIds: readonly string[];
  readonly buildRaptorTree: RaptorTreeBuilder;
  /** Injected so tests never depend on real timers (rule-testing rule 6).
   * Defaults to `nodeIntervalTick` in production. */
  readonly scheduleTick?: ScheduleTick;
  /** `BuildRaptorTree.execute` already degrades per-cluster internally (see
   * that class's own doc comment) — this hook exists only so a rejection
   * this scheduler's own call site didn't anticipate (e.g. a resolve-
   * then-acquire failure for a genuinely unusable tenant) never crashes the
   * process or silently vanishes, and never aborts the REST of the tick's
   * tenants. */
  readonly onTenantError?: (tenantID: string, error: unknown) => void;
}

/**
 * Drives `BuildRaptorTree.execute(tenantID)` for every configured tenant, on
 * a fixed interval. No RAPTOR business logic of its own (see module doc) —
 * start, stop, tick once per elapsed interval, never overlap two concurrent
 * ticks, one tenant's failure never aborts another's.
 */
export class RaptorScheduler {
  private handle: ScheduledTick | null = null;
  private tickInFlight = false;

  constructor(private readonly options: RaptorSchedulerOptions) {}

  /** Idempotent — calling `start()` while already started is a no-op. */
  start(): void {
    if (this.handle) {
      return;
    }
    const scheduleTick = this.options.scheduleTick ?? nodeIntervalTick;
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
   * concurrently — a full multi-tenant RAPTOR pass can easily outrun
   * `intervalMs` (the whole point of "safe to re-run repeatedly" is that a
   * skipped tick costs nothing but staleness until the next one).
   *
   * Sequential per tenant (not `Promise.all`): every tenant shares the same
   * underlying connection pool map, so running every tenant's
   * (potentially large) clustering pass concurrently would risk pool
   * exhaustion for no throughput benefit RAPTOR's own batch-window
   * tolerance actually needs.
   */
  async tick(): Promise<void> {
    if (this.tickInFlight) {
      return;
    }
    this.tickInFlight = true;
    try {
      for (const tenantID of this.options.tenantIds) {
        try {
          await this.options.buildRaptorTree.execute(tenantID);
        } catch (error) {
          this.options.onTenantError?.(tenantID, error);
        }
      }
    } finally {
      this.tickInFlight = false;
    }
  }
}
