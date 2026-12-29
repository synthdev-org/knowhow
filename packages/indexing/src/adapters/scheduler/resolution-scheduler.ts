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
//
// AMENDED (Decision 16, docs/plans/plan-workstream-d.md Phase 1/2, 2026-09-26):
// gains a SECOND per-tenant step, once per tenant per tick, BEFORE that
// tenant's per-container loop — building the tenant-wide `CrossContainerCandidate[]`
// index via the newly injected `tenantCandidateIndexBuilder` (spec-code-ast-
// analysis.md "Scale"/"Ports", "Port-shape decision for the tenant-wide
// read"). Still NO resolution business logic of its own: the actual index
// build (reading manifests, dispatching to each resolver's own
// `extractCandidateName?()`, the same-package-name collision tie-break) lives
// entirely in `TenantCandidateIndexBuilder`
// (adapters/scheduler/tenant-candidate-index-builder.ts) — this class only
// calls it, bounds it with `tenantIndexBuildTimeoutMs`, and degrades to
// intra-container-only resolution (`crossContainerCandidates: []`) for that
// tenant this tick on either a thrown error or a timeout, mirroring
// `onContainerError`/`onContainerTimeout`'s own "never abort the tick" shape
// with a new, distinct `onTenantIndexBuildError`/`onTenantIndexBuildTimeout`
// hook pair — the once-per-tenant result is then threaded into every
// container's `resolveCrossFileEdges.execute()` call for that tenant this
// tick, so it is built exactly once per tenant per tick, never rebuilt
// per-container.

import type { CrossContainerCandidate } from "@knowhow/code-analysis";
import { TimeoutError, withTimeout } from "@knowhow/timeouts";

import type { CrossContainerResolutionRun } from "../../domain/cross-container-resolution-rate.js";
import { CrossContainerResolutionWindow } from "./cross-container-resolution-window.js";

/** Trailing-window size for the cross-container resolution-rate observability metric
 * (docs/plans/plan-workstream-d.md Phase 4) — a fixed constant, never a runtime config knob (see
 * `cross-container-resolution-window.ts`'s own header for why). `N = 24`, roughly the last day's
 * worth of ticks at this job's own nightly-class cadence (spec-code-ast-analysis.md Decision 9). */
const CROSS_CONTAINER_RESOLUTION_RATE_WINDOW_SIZE = 24;

/** Structurally reads `result` for the two cross-container count fields
 * (`resolve-cross-file-edges.ts`'s own additive `crossContainerEdgesResolved`/
 * `crossContainerEdgesDropped`, Phase 4) WITHOUT widening `CrossFileEdgeResolver.execute()`'s own
 * `Promise<unknown>` return type. (Code-review note, 2026-09-28: this function DOES have an
 * opinion on two named fields of the result now — the interface's own doc comment below is
 * intentionally imprecise on that point, not stale, because the whole reason `execute()` keeps
 * `Promise<unknown>` rather than a named result type is so this defensive, duck-typed read stays
 * the ONLY place that opinion is expressed; widening the port's return type to require these
 * fields would remove the deliberately-tested backward-compatible degrade path below for any
 * caller/fake whose result predates or omits them.) A `result` missing either field (any
 * pre-Phase-4 caller, or a fake `execute()` in a test that returns `undefined`/some unrelated
 * shape) defaults to `{0, 0}` rather than throwing or logging `NaN` — this is a purely
 * observational metric, never a reason to fail a container's own run. */
function extractCrossContainerCounts(result: unknown): CrossContainerResolutionRun {
  if (
    typeof result === "object" &&
    result !== null &&
    typeof (result as Record<string, unknown>).crossContainerEdgesResolved === "number" &&
    typeof (result as Record<string, unknown>).crossContainerEdgesDropped === "number"
  ) {
    const typed = result as { crossContainerEdgesResolved: number; crossContainerEdgesDropped: number };
    return { crossContainerEdgesResolved: typed.crossContainerEdgesResolved, crossContainerEdgesDropped: typed.crossContainerEdgesDropped };
  }
  return { crossContainerEdgesResolved: 0, crossContainerEdgesDropped: 0 };
}

/** Default `onCrossContainerResolutionRate` — same "always-visible-somewhere" rationale as
 * `defaultOnContainerSuccess` below. */
function defaultOnCrossContainerResolutionRate(tenantID: string, rate: number, windowSize: number): void {
  // eslint-disable-next-line no-console
  console.info("cross-container-resolution-rate", { tenantId: tenantID, rate, windowSize });
}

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
  // AMENDED (Decision 16, docs/plans/plan-workstream-d.md Phase 2, 2026-09-26): widened with a
  // fourth, required parameter — the tenant-wide candidate index built ONCE per tenant per tick
  // (see this file's own header comment) and threaded into every container's call for that
  // tenant this tick.
  execute(tenantID: string, repo: string, branch: string, crossContainerCandidates: CrossContainerCandidate[]): Promise<unknown>;
}

/** The structural shape this scheduler depends on for the tenant-wide candidate-index build step
 * (Decision 16) — `resolution-scheduler.ts` depends on this interface, never on
 * `TenantCandidateIndexBuilder` the concrete class (architecture rule 3; mirrors
 * `ContainerDiscovery`/`CrossFileEdgeResolver` above, each a narrow structural port this file
 * itself declares rather than importing the concrete adapter). Named `...Port`, distinct from the
 * concrete `TenantCandidateIndexBuilder` class in the sibling
 * `tenant-candidate-index-builder.ts` (which structurally implements this same shape), so the two
 * names never collide at an import site that needs both. */
export interface TenantCandidateIndexBuilderPort {
  build(tenantID: string): Promise<CrossContainerCandidate[]>;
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
  /** AMENDED (Decision 16): builds the tenant-wide `CrossContainerCandidate[]` index once per
   * tenant per tick, before that tenant's per-container loop — see this file's own header
   * comment. Mirrors how `containerDiscovery` is already injected here rather than embedded as
   * scheduler business logic. */
  readonly tenantCandidateIndexBuilder: TenantCandidateIndexBuilderPort;
  /** AMENDED (Decision 16): wall-clock cap, in milliseconds, on one tenant's
   * `tenantCandidateIndexBuilder.build()` call — same `Promise.race`-against-a-deadline mechanism
   * `containerTimeoutMs` already uses for a container's own run (spec-code-ast-analysis.md
   * "Performance"/"Reliability", default 600,000ms/10min at the composition root's config
   * loader). A build exceeding this degrades that tenant to intra-container-only resolution for
   * this tick (`crossContainerCandidates: []`) rather than stalling every subsequent tenant in
   * this strictly-sequential tick loop. */
  readonly tenantIndexBuildTimeoutMs: number;
  /** Injected so tests never depend on real timers (rule-testing rule 6).
   * Defaults to `nodeResolutionIntervalTick` in production. */
  readonly scheduleTick?: ScheduleResolutionTick;
  /** Fires once per tenant whose OWN container-discovery call threw — the
   * tick still proceeds to the next tenant. */
  readonly onTenantDiscoveryError?: (tenantID: string, error: unknown) => void;
  /** AMENDED (Decision 16): fires once per tenant whose `tenantCandidateIndexBuilder.build()`
   * call threw (a genuine failure, NOT a timeout — see `onTenantIndexBuildTimeout` below for that
   * distinct case). The tenant's containers still resolve this tick, degraded to
   * intra-container-only (`crossContainerCandidates: []`). */
  readonly onTenantIndexBuildError?: (tenantID: string, error: unknown) => void;
  /** AMENDED (Decision 16): fires once per tenant whose `tenantCandidateIndexBuilder.build()`
   * call exceeded `tenantIndexBuildTimeoutMs` — logged under a DISTINCT event from
   * `onTenantIndexBuildError` above, mirroring `onContainerTimeout`'s own distinctness from
   * `onContainerError`. Same degrade-and-continue behavior as a build error. */
  readonly onTenantIndexBuildTimeout?: (tenantID: string) => void;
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
  /** ADDED (docs/plans/plan-workstream-d.md Phase 4): fires once per tenant per tick, after every
   * container that tenant had this tick has finished (success, error, or timeout) — carries the
   * cross-container resolution rate computed by `crossContainerResolutionRate` over that tenant's
   * own trailing window of the last `CROSS_CONTAINER_RESOLUTION_RATE_WINDOW_SIZE` ticks'
   * aggregated counts. Defaults to `defaultOnCrossContainerResolutionRate` (a `console.info`
   * logging the `cross-container-resolution-rate` event), same "always visible somewhere even for
   * every caller that never wires a custom hook in" rationale as `onContainerSuccess` above. */
  readonly onCrossContainerResolutionRate?: (tenantID: string, rate: number, windowSize: number) => void;
}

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
  /** ADDED (docs/plans/plan-workstream-d.md Phase 4): one instance for this scheduler's entire
   * process lifetime, constructed once here with the fixed window-size constant above (never a
   * runtime config knob — see that class's own header). A process restart means a brand-new
   * `ResolutionScheduler`, hence a brand-new `CrossContainerResolutionWindow` with an empty
   * per-tenant window — the accepted, stated limitation this metric's own doc comment names. */
  private readonly crossContainerResolutionWindow = new CrossContainerResolutionWindow({
    windowSize: CROSS_CONTAINER_RESOLUTION_RATE_WINDOW_SIZE,
  });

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

        // AMENDED (Decision 16): built ONCE per tenant per tick, before this tenant's
        // per-container loop — see this file's own header comment. Never aborts the tick on
        // either a thrown error or a timeout; degrades to intra-container-only resolution
        // (`[]`) for this tenant this tick instead.
        const crossContainerCandidates = await this.buildTenantCandidateIndex(tenantID);

        // ADDED (docs/plans/plan-workstream-d.md Phase 4): aggregated across every container this
        // tenant has this tick (a container that errored/timed out contributes {0, 0} — its own
        // failure is already reported via onContainerError/onContainerTimeout, this metric is
        // purely additive on top, never a reason to fail or skip a container).
        let tickResolved = 0;
        let tickDropped = 0;
        for (const { repo, branch } of containers) {
          const counts = await this.runOneContainer(tenantID, repo, branch, crossContainerCandidates);
          if (counts) {
            tickResolved += counts.crossContainerEdgesResolved;
            tickDropped += counts.crossContainerEdgesDropped;
          }
        }

        const rate = this.crossContainerResolutionWindow.recordTick(tenantID, {
          crossContainerEdgesResolved: tickResolved,
          crossContainerEdgesDropped: tickDropped,
        });
        (this.options.onCrossContainerResolutionRate ?? defaultOnCrossContainerResolutionRate)(
          tenantID,
          rate,
          CROSS_CONTAINER_RESOLUTION_RATE_WINDOW_SIZE,
        );
      }
    } finally {
      this.tickInFlight = false;
    }
  }

  // Code-review fix (2026-09-28): reuses the shared `withTimeout`/`TimeoutError` primitive
  // (packages/timeouts, promoted out of search/'s HyDE timeout helper specifically so callers like
  // this one don't have to reimplement it) instead of hand-rolling a second
  // Promise.race/setTimeout/clearTimeout scaffold that duplicated `runOneContainer`'s own shape.
  private async buildTenantCandidateIndex(tenantID: string): Promise<CrossContainerCandidate[]> {
    const result = await this.raceWithTimeout(
      this.options.tenantCandidateIndexBuilder.build(tenantID),
      this.options.tenantIndexBuildTimeoutMs,
      "tenant-candidate-index-build",
      () => this.options.onTenantIndexBuildTimeout?.(tenantID),
      (error) => this.options.onTenantIndexBuildError?.(tenantID, error),
    );
    return result.settled ? result.value : [];
  }

  // CODE-REVIEW FIX (2026-09-28, second pass): both `buildTenantCandidateIndex` and
  // `runOneContainer` had already migrated to the shared `withTimeout`/`TimeoutError` primitive
  // (see comment above), but each kept its own hand-duplicated ~15-line wrapper around that call —
  // the same "suppress the loser's late rejection, branch on TimeoutError vs a real error, degrade
  // to a fallback value" scaffold, differing only in which promise/timeout/label/hooks were
  // plugged in. Extracted here so that scaffold exists exactly once. Late-rejection suppression is
  // still needed — `withTimeout` doesn't attach its own handler to the losing promise, so a call
  // that loses the race could still reject well after this method has already returned, which
  // would otherwise be a genuinely unhandled promise rejection.
  //
  // CODE-REVIEW FIX (2026-09-28, third pass): this used to return `T | undefined`, with `undefined`
  // doing double duty as "timed out or errored" AND "the wrapped promise legitimately resolved to
  // `undefined`" — exactly the ambiguity the original hand-rolled scaffold's own `CONTAINER_TIMED_OUT`
  // `Symbol` sentinel (removed during the `withTimeout` migration above) existed to prevent. A caller
  // whose wrapped promise resolves `undefined` (any `CrossFileEdgeResolver.execute()` fake/
  // implementation is free to, since the port's return type is `Promise<unknown>`) would have that
  // legitimate result silently treated as a timeout/error by `runOneContainer` below — `onContainerSuccess`
  // never fires, but neither does `onContainerTimeout`/`onContainerError`, since neither branch actually
  // ran. Returns a discriminated result instead so a legitimate `undefined` value is distinguishable from
  // "raced and lost".
  private async raceWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string,
    onTimeout: () => void,
    onError: (error: unknown) => void,
  ): Promise<{ settled: true; value: T } | { settled: false }> {
    const suppressLateRejection = promise.catch(() => undefined);

    try {
      const value = await withTimeout(promise, timeoutMs, label);
      return { settled: true, value };
    } catch (error) {
      if (error instanceof TimeoutError) {
        onTimeout();
      } else {
        onError(error);
      }
      return { settled: false };
    } finally {
      void suppressLateRejection;
    }
  }

  /** Returns this container's cross-container resolution counts on a successful run (Phase 4's
   * own additive metric — see `extractCrossContainerCounts`'s doc comment above), or `undefined`
   * on a timeout or a genuine error (that container contributed nothing observable this tick,
   * consistent with its failure already being reported via `onContainerTimeout`/`onContainerError`
   * below). */
  // Code-review fix (2026-09-28): migrated to the shared `withTimeout`/`TimeoutError` primitive
  // (packages/timeouts) — this method was the very Promise.race/setTimeout/clearTimeout scaffold
  // `buildTenantCandidateIndex`'s own fix comment (above) already named as the duplicate to
  // eliminate; only that one method was migrated at the time, leaving this one as the last
  // hand-rolled copy. Also uses the shared `raceWithTimeout` wrapper (second-pass fix, above) for
  // the same late-rejection-suppression/branch/degrade scaffold `buildTenantCandidateIndex` needs.
  private async runOneContainer(
    tenantID: string,
    repo: string,
    branch: string,
    crossContainerCandidates: CrossContainerCandidate[],
  ): Promise<CrossContainerResolutionRun | undefined> {
    const onContainerSuccess = this.options.onContainerSuccess ?? defaultOnContainerSuccess;
    const result = await this.raceWithTimeout(
      this.options.resolveCrossFileEdges.execute(tenantID, repo, branch, crossContainerCandidates),
      this.options.containerTimeoutMs,
      "resolve-cross-file-edges-container",
      () => this.options.onContainerTimeout?.(tenantID, repo, branch),
      (error) => this.options.onContainerError?.(tenantID, repo, branch, error),
    );
    if (!result.settled) return undefined;
    onContainerSuccess(tenantID, repo, branch, result.value);
    return extractCrossContainerCounts(result.value);
  }
}
