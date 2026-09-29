// crossContainerResolutionRate — Phase 4 of docs/plans/plan-workstream-d.md ("Doc closure +
// resolution-rate observability"). A plain, pure, injectable domain function (architecture rule 3
// — pure domain logic, no ports, no I/O) computing a per-tenant "how much of what this deployment
// tried to resolve across containers actually landed" ratio over a caller-supplied sequence of
// per-tick run counts.
//
// `resolution-scheduler.ts` (adapters/scheduler/) is the sole production caller: it maintains a
// small in-memory, per-tenant trailing window of the last N=24 ticks' counts
// (`cross-container-resolution-window.ts`, same directory) and calls this function over that
// window once per tenant per tick, logging the result as a `cross-container-resolution-rate`
// structured-log event. This file itself has no knowledge of ticks, windows, tenants, or logging
// — just the ratio.

export interface CrossContainerResolutionRun {
  /** Cross-container edges successfully written to the graph this run — see
   * `resolve-cross-file-edges.ts`'s own `crossContainerEdgesResolved` field doc comment for
   * exactly what counts as "cross-container" (an edge whose `toPath` points at a DIFFERENT
   * container than the one being resolved this run). */
  crossContainerEdgesResolved: number;
  /** Cross-container edges this run's resolver computed but that never made it into the graph —
   * see `resolve-cross-file-edges.ts`'s own `crossContainerEdgesDropped` field doc comment for the
   * precise, narrower-than-it-sounds definition (a per-file write failure, never a resolver-side
   * "no matching candidate" miss, which is invisible at this layer and not counted here). */
  crossContainerEdgesDropped: number;
}

/**
 * The fraction of cross-container resolution attempts, across every run in `runs`, that actually
 * resolved rather than being dropped: `sum(resolved) / sum(resolved + dropped)`. Sums across every
 * run BEFORE dividing — a per-run average would let a small, unlucky run skew the number as much
 * as a run that touched a thousand imports.
 *
 * Returns `0`, never `NaN`, when the denominator is zero — an empty `runs` array, or every run's
 * own resolved+dropped both zero (a tenant with no cross-container activity at all this window is
 * "no data," not "0% resolution rate," but `0` is the safer, non-`NaN` default for a value that
 * gets logged/graphed downstream).
 */
export function crossContainerResolutionRate(runs: readonly CrossContainerResolutionRun[]): number {
  let resolved = 0;
  let dropped = 0;
  for (const run of runs) {
    resolved += run.crossContainerEdgesResolved;
    dropped += run.crossContainerEdgesDropped;
  }
  const total = resolved + dropped;
  return total === 0 ? 0 : resolved / total;
}
