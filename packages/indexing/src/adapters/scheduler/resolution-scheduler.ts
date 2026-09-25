// indexing/'s OWN interval-loop driver for the cross-file-resolution batch
// job (docs/plans/plan-code-ast-analysis.md Phase 4, "Own scheduling loop at
// the composition root" — nightly, per container, per tenant; spec-
// modules.md "Background work": no shared scheduler module). Structurally
// mirrors `raptor-scheduler.ts`/`community-detection-scheduler.ts` (own
// injectable `ScheduleTick`, one instance per job, hand-rolled rather than
// shared — same rationale those two files' own header comments already
// document), but is NOT just another copy of that shape: `RaptorScheduler`/
// `CommunityDetectionScheduler` run one `execute(tenantID)` call per
// configured tenant; this job ALSO needs per-tenant CONTAINER DISCOVERY
// (`ContainerDiscovery.listCodeContainers`) and PER-CONTAINER failure
// isolation + a wall-clock timeout — a third, genuinely distinct shape, not
// a variation worth forcing into the other two's.
//
// Contains NO resolution business logic of its own — that belongs entirely
// to `ResolveCrossFileEdges` (app/resolve-cross-file-edges.ts). This class's
// only job: start, stop, tick once per elapsed interval, discover this
// tenant's containers, run one resolution PER CONTAINER, never let one
// container's failure (or timeout) abort the rest of the tick, never overlap
// two concurrent ticks.

export interface ScheduledResolutionTick {
  cancel(): void;
}

/** Schedules `callback` to run every `intervalMs`; returns a handle to
 * cancel it. Production default is `nodeResolutionIntervalTick` (below);
 * tests inject their own to control exactly when `callback` fires. */
export type ScheduleResolutionTick = (callback: () => void, intervalMs: number) => ScheduledResolutionTick;

/** The real, production `ScheduleResolutionTick` — a thin wrapper over
 * `setInterval`/`clearInterval`. Never used directly in a test. */
export const nodeResolutionIntervalTick: ScheduleResolutionTick = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  return {
    cancel: () => clearInterval(handle),
  };
};

export interface CrossFileEdgeResolver {
  execute(tenantID: string, repo: string, branch: string): Promise<unknown>;
}

/** Default `onContainerSuccess` (docs/plans/plan-extend-graph.md Phase 3) —
 * unlike `onTenantDiscoveryError`/`onContainerError`/`onContainerTimeout`
 * below (which are pure `?.()` no-ops when omitted), this hook DOES have a
 * real default so a successful run's `durationMs` (and every other
 * `ResolveCrossFileEdgesResult` field) is always visible somewhere, even for
 * every caller that predates this hook and never wires one in. */
function defaultOnContainerSuccess(tenantID: string, repo: string, branch: string, result: unknown): void {
  // eslint-disable-next-line no-console
  console.info("indexing: resolution run completed for a container", { tenantId: tenantID, repo, branch, result });
}

export interface ContainerDiscovery {
  listCodeContainers(tenantID: string): Promise<Array<{ repo: string; branch: string }>>;
}

export interface ResolutionSchedulerOptions {
  /** How often to attempt a tick. Nightly by default (see
   * apps/server/src/config/indexing.config.ts's own resolution config). */
  readonly intervalMs: number;
  /** Every tenant to run container discovery + resolution for, on every
   * tick — REUSES the SAME tenant-id list `RaptorScheduler`'s own config
   * already enumerates (docs/plans/plan-code-ast-analysis.md Phase 4: "the
   * tick iterates the same tenant-id list RAPTOR's own scheduler already
   * enumerates"), wired at the composition root (apps/server/src/main.ts) —
   * this class itself has no opinion on where the list came from. */
  readonly tenantIds: readonly string[];
  /** Per-container wall-clock cap, in milliseconds (Reliability NFR — 2h
   * default). A container's run exceeding this is NOT forcibly killed
   * (Node has no primitive to cancel arbitrary in-flight async work); this
   * scheduler instead stops WAITING on it and moves the tick on to the next
   * container, logging the distinct `onContainerTimeout` event below — the
   * bounded resource is the SCHEDULER'S OWN tick, never left to hang
   * indefinitely on one pathological container. */
  readonly containerTimeoutMs: number;
  readonly resolveCrossFileEdges: CrossFileEdgeResolver;
  readonly containerDiscovery: ContainerDiscovery;
  /** Injected so tests never depend on real timers (rule-testing rule 6).
   * Defaults to `nodeResolutionIntervalTick` in production. */
  readonly scheduleTick?: ScheduleResolutionTick;
  /** Fires once per tenant whose OWN container-discovery call threw — the
   * tick still proceeds to the next tenant. */
  readonly onTenantDiscoveryError?: (tenantID: string, error: unknown) => void;
  /** Fires once per container whose run threw (a genuine failure, NOT a
   * timeout — see `onContainerTimeout` below for that distinct case). */
  readonly onContainerError?: (tenantID: string, repo: string, branch: string, error: unknown) => void;
  /** Fires once per container whose run exceeded `containerTimeoutMs` —
   * logged under a DISTINCT event from `onContainerError` (Phase 4's own
   * "a distinct logged event (resolution-job-timeout) separate from a
   * normal low-import-count completion"). */
  readonly onContainerTimeout?: (tenantID: string, repo: string, branch: string) => void;
  /** Fires once per container whose run completed successfully (never for a
   * timeout — see `onContainerTimeout` above for that distinct case; never
   * for a genuine failure — see `onContainerError` above). Carries the raw
   * `resolveCrossFileEdges.execute()` result (whatever shape the caller's
   * `CrossFileEdgeResolver` returns — this class has no opinion on it, per
   * `CrossFileEdgeResolver.execute`'s own `Promise<unknown>` signature).
   * Defaults to `defaultOnContainerSuccess` above (a `console.info` logging
   * the full result, including its `durationMs` field). */
  readonly onContainerSuccess?: (tenantID: string, repo: string, branch: string, result: unknown) => void;
}

/** Distinguishes "the timeout won the race" from "the real result won the
 * race" without relying on `undefined`/`null` (a legitimate resolution
 * result could itself be either). */
const CONTAINER_TIMED_OUT = Symbol("resolution-scheduler-container-timed-out");

/**
 * Drives `ResolveCrossFileEdges.execute(tenantID, repo, branch)` for every
 * `(repo, branch)` container of every configured tenant, on a fixed
 * interval. No resolution business logic of its own (see module doc) —
 * start, stop, tick once per elapsed interval, never overlap two concurrent
 * ticks, one tenant's discovery failure or one container's run failure/
 * timeout never aborts the rest of the tick.
 */
export class ResolutionScheduler {
  private handle: ScheduledResolutionTick | null = null;
  private tickInFlight = false;

  constructor(private readonly options: ResolutionSchedulerOptions) {}

  /** Idempotent — calling `start()` while already started is a no-op. */
  start(): void {
    if (this.handle) {
      return;
    }
    const scheduleTick = this.options.scheduleTick ?? nodeResolutionIntervalTick;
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
   * `scheduleTick`) so tests can await a tick's completion deterministically.
   *
   * Serialization: if a tick is already in flight when another is
   * triggered, the new one is skipped rather than queued or run
   * concurrently — same "a skipped tick costs nothing but staleness until
   * the next one" convention `RaptorScheduler`/`CommunityDetectionScheduler`
   * already use.
   *
   * Sequential per tenant AND per container (not `Promise.all`) — a slow or
   * large container should not starve the pool other containers/tenants'
   * runs also need, and running every container concurrently would risk
   * pool exhaustion for no throughput benefit this batch job's own nightly
   * cadence actually needs.
   */
  async tick(): Promise<void> {
    if (this.tickInFlight) {
      return;
    }
    this.tickInFlight = true;
    try {
      for (const tenantID of this.options.tenantIds) {
        let containers: Array<{ repo: string; branch: string }>;
        try {
          containers = await this.options.containerDiscovery.listCodeContainers(tenantID);
        } catch (error) {
          this.options.onTenantDiscoveryError?.(tenantID, error);
          continue;
        }

        for (const { repo, branch } of containers) {
          await this.runOneContainer(tenantID, repo, branch);
        }
      }
    } finally {
      this.tickInFlight = false;
    }
  }

  private async runOneContainer(tenantID: string, repo: string, branch: string): Promise<void> {
    const onContainerSuccess = this.options.onContainerSuccess ?? defaultOnContainerSuccess;
    const executePromise = this.options.resolveCrossFileEdges.execute(tenantID, repo, branch);
    // A container that later loses the race below may still reject on its
    // own time, well after this method has already returned — without this,
    // that late rejection would be a genuinely unhandled promise rejection
    // (Node's default behavior is to crash the process on one). The
    // container's own failure was ALREADY reported (as a timeout, not this
    // error) by the time this fires; this exists purely to prevent a
    // process crash, not to double-report.
    const suppressLateRejection = executePromise.catch(() => {});

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<typeof CONTAINER_TIMED_OUT>((resolve) => {
      timeoutHandle = setTimeout(() => resolve(CONTAINER_TIMED_OUT), this.options.containerTimeoutMs);
    });

    try {
      const result = await Promise.race([executePromise, timeoutPromise]);
      if (result === CONTAINER_TIMED_OUT) {
        this.options.onContainerTimeout?.(tenantID, repo, branch);
      } else {
        onContainerSuccess(tenantID, repo, branch, result);
      }
    } catch (error) {
      this.options.onContainerError?.(tenantID, repo, branch, error);
    } finally {
      clearTimeout(timeoutHandle);
      void suppressLateRejection;
    }
  }
}
