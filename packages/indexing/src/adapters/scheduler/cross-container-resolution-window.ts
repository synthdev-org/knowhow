// CrossContainerResolutionWindow — Phase 4 of docs/plans/plan-workstream-d.md ("Doc closure +
// resolution-rate observability"). Adapter-layer, in-memory-only bookkeeping — mirrors
// `resolve-cross-file-edges.ts`'s own `carryOverByContainer` convention (a private Map living
// directly on the class that owns this tick-to-tick state, never persisted). Wraps the pure
// `crossContainerResolutionRate` domain function (../../domain/cross-container-resolution-rate.js)
// with the per-tenant trailing-window maintenance `resolution-scheduler.ts`'s own header comment
// describes: append this tick's counts, trim to the most recent `windowSize` entries, call the
// rate function over the trimmed window, and return the result for the caller to log.
//
// `windowSize`/`rateFn` are both constructor-injected so this class is directly unit-testable with
// a small window (rule-testing rule 1) WITHOUT `resolution-scheduler.ts` exposing a runtime config
// knob for `N` — production wiring (resolution-scheduler.ts) always constructs this class with the
// fixed `CROSS_CONTAINER_RESOLUTION_RATE_WINDOW_SIZE = 24` constant, never a configured value
// (Phase 4's own "nothing about this purely observational metric justifies a runtime config knob").
//
// A process restart drops resolution-scheduler.ts's own instance of this class (and its in-memory
// `windowByTenant` Map) entirely, resetting every tenant's window to empty on the next process
// start — an accepted, stated limitation (Phase 4's own "pure observability with no fallback
// behavior depending on it"), not a bug to fix here.

import { crossContainerResolutionRate, type CrossContainerResolutionRun } from "../../domain/cross-container-resolution-rate.js";

export interface CrossContainerResolutionWindowDeps {
  readonly windowSize: number;
  /** Defaults to the real `crossContainerResolutionRate` domain function; overridable so a test
   * can spy on exactly which window (contents/length) it's called with, without needing to
   * hand-compute the expected rate itself. */
  readonly rateFn?: (runs: readonly CrossContainerResolutionRun[]) => number;
}

export class CrossContainerResolutionWindow {
  private readonly windowByTenant = new Map<string, CrossContainerResolutionRun[]>();

  constructor(private readonly deps: CrossContainerResolutionWindowDeps) {}

  /** Appends `run` (this tick's counts, aggregated across every container this tenant had this
   * tick) to `tenantID`'s trailing window, trims to the most recent `windowSize` entries (the
   * oldest dropped first once the window is full), and returns the rate computed over the
   * resulting window. This class has no logging/I-O concern of its own — the caller
   * (`resolution-scheduler.ts`'s own tick loop) is responsible for logging the returned rate as
   * the `cross-container-resolution-rate` event. */
  recordTick(tenantID: string, run: CrossContainerResolutionRun): number {
    const rateFn = this.deps.rateFn ?? crossContainerResolutionRate;
    const priorWindow = this.windowByTenant.get(tenantID) ?? [];
    const nextWindow = [...priorWindow, run].slice(-this.deps.windowSize);
    this.windowByTenant.set(tenantID, nextWindow);
    return rateFn(nextWindow);
  }
}
