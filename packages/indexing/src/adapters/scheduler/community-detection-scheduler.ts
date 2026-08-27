// indexing/'s OWN interval-loop driver for the community-detection batch job
// (Layer 4, plan-phase-5.md "The community-detection batch job
// (indexing-owned)": "same background-work stance as RAPTOR: its own loop,
// own config namespace, wired at the composition root, no shared scheduler";
// spec-modules.md "Background work").
//
// A SEPARATE implementation from `raptor-scheduler.ts`, not a shared/generic
// scheduler reused across both batch jobs — deliberately, even though the
// two classes' shapes are structurally identical (`{execute(tenantID):
// Promise<unknown>}` driven on a fixed interval, sequentially per configured
// tenant): `raptor-scheduler.ts`'s own header comment already establishes
// the precedent that this package hand-rolls its OWN copy of this pattern
// rather than importing a sibling's (there, connectors/runtime's
// interval-scheduler.ts; here, RaptorScheduler itself) — "architecture rule
// 5 ('a module must never reach back into another module's internals'):
// this applies just as much to a sibling module's adapter as to its
// domain," and the explicit no-shared-scheduler decision means each batch
// loop stays independently extractable (rule 6 — a future split of RAPTOR
// vs. community-detection into different lifecycles, flagged as a genuine
// watch item in plan-phase-5.md's Risks, must not be blocked by a shared
// scheduler class neither one fully owns).
//
// Contains NO community-detection business logic of its own — that belongs
// entirely to `DetectCommunities` (app/detect-communities.ts). This class's
// only job: start, stop, tick once per elapsed interval, run
// `DetectCommunities.execute` once per configured tenant per tick
// (sequentially — a slow/large tenant should not starve a pool other
// tenants' runs also need), never let a per-tenant failure abort the rest of
// the tick, never overlap two concurrent ticks.

export interface ScheduledCommunityDetectionTick {
  cancel(): void;
}

/** Schedules `callback` to run every `intervalMs`; returns a handle to
 * cancel it. Production default is `nodeCommunityDetectionIntervalTick`
 * (below); tests inject their own to control exactly when `callback`
 * fires. */
export type ScheduleCommunityDetectionTick = (
  callback: () => void,
  intervalMs: number,
) => ScheduledCommunityDetectionTick;

/** The real, production `ScheduleCommunityDetectionTick` — a thin wrapper
 * over `setInterval`/`clearInterval`. Never used directly in a test. */
export const nodeCommunityDetectionIntervalTick: ScheduleCommunityDetectionTick = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  return {
    cancel: () => clearInterval(handle),
  };
};

export interface CommunityDetector {
  execute(tenantID: string): Promise<unknown>;
}

export interface CommunityDetectionSchedulerOptions {
  /** How often to attempt a tick. */
  readonly intervalMs: number;
  /** Every tenant to run `DetectCommunities` for, on every tick — same
   * config-driven convention as `RaptorSchedulerOptions.tenantIds`
   * (tenancy/ has no "list all tenants" port to discover this itself). */
  readonly tenantIds: readonly string[];
  readonly detectCommunities: CommunityDetector;
  /** Injected so tests never depend on real timers (rule-testing rule 6).
   * Defaults to `nodeCommunityDetectionIntervalTick` in production. */
  readonly scheduleTick?: ScheduleCommunityDetectionTick;
  /** `DetectCommunities.execute` already degrades per-community internally
   * (see that class's own doc comment) — this hook exists only so a
   * rejection this scheduler's own call site didn't anticipate (e.g. a
   * resolve-then-acquire failure for a genuinely unusable tenant) never
   * crashes the process or silently vanishes, and never aborts the REST of
   * the tick's tenants. */
  readonly onTenantError?: (tenantID: string, error: unknown) => void;
}

/**
 * Drives `DetectCommunities.execute(tenantID)` for every configured tenant,
 * on a fixed interval. No community-detection business logic of its own
 * (see module doc) — start, stop, tick once per elapsed interval, never
 * overlap two concurrent ticks, one tenant's failure never aborts another's.
 */
export class CommunityDetectionScheduler {
  private handle: ScheduledCommunityDetectionTick | null = null;
  private tickInFlight = false;

  constructor(private readonly options: CommunityDetectionSchedulerOptions) {}

  /** Idempotent — calling `start()` while already started is a no-op. */
  start(): void {
    if (this.handle) {
      return;
    }
    const scheduleTick = this.options.scheduleTick ?? nodeCommunityDetectionIntervalTick;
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
   * concurrently — a full multi-tenant community-detection pass can easily
   * outrun `intervalMs` (the whole point of "safe to re-run repeatedly" is
   * that a skipped tick costs nothing but staleness until the next one).
   *
   * Sequential per tenant (not `Promise.all`): every tenant shares the same
   * underlying connection pool map, so running every tenant's (potentially
   * large) detection pass concurrently would risk pool exhaustion for no
   * throughput benefit this batch job's own batch-window tolerance actually
   * needs.
   */
  async tick(): Promise<void> {
    if (this.tickInFlight) {
      return;
    }
    this.tickInFlight = true;
    try {
      for (const tenantID of this.options.tenantIds) {
        try {
          await this.options.detectCommunities.execute(tenantID);
        } catch (error) {
          this.options.onTenantError?.(tenantID, error);
        }
      }
    } finally {
      this.tickInFlight = false;
    }
  }
}
