// Sweep diffing + the incomplete-live-set skip guard (docs/plans/plan-phase-3.md
// "Sweep-diff deletion"; spec-connectors.md "Deletion correctness"). Pure, no
// I/O — the runtime's whole-source sweep (a later app-layer stage) unions
// every contributing container's `fetchAll` live set (already
// instance-qualified — see `instance-identity.ts`) and hands both sets here;
// this module only decides WHICH ids to delete and WHETHER it's safe to
// delete anything at all this cycle.

/**
 * Per-container outcome of the `fetchAll` enumeration that feeds one
 * whole-source sweep. `'quarantined'` covers a container the runtime skipped
 * outright because it's already quarantined (per `retry-policy.ts`);
 * `'deferred'` covers one the runtime deliberately skipped because its
 * backoff delay (`nextAttemptAt`, per `retry-policy.ts`'s
 * `isBackoffPending`) hasn't elapsed yet — never attempted, not failed;
 * `'errored'` covers one whose `fetchAll` call itself threw (or otherwise
 * did not complete cleanly) this cycle. Every non-`'ok'` outcome means the
 * container's live set is incomplete/unknown for this sweep — the
 * distinctions exist for observability (a deliberate skip must not read as
 * an attempted-and-failed sync in outcomes/logs), not for the delete guard.
 */
export type ContainerFetchOutcome = "ok" | "quarantined" | "errored" | "deferred";

/**
 * The sweep may delete anything only if EVERY contributing container across
 * EVERY instance of the source completed its `fetchAll` cleanly this cycle
 * — the guard is evaluated over the whole union, not per container: one
 * unreachable container suppresses deletes for the entire source (never a
 * partial delete based on partial knowledge). `'deferred'` (skipped for
 * backoff, never attempted) suppresses deletes exactly like
 * `'quarantined'`/`'errored'` — its live set is just as unknown. An empty
 * outcome list (no configured containers at all) is vacuously "may
 * proceed" — there is nothing to be incomplete about.
 */
export function canProceedWithSweepDeletes(outcomes: readonly ContainerFetchOutcome[]): boolean {
  return outcomes.every((outcome) => outcome === "ok");
}

/**
 * Plain set-difference: every id `ListDocumentRefs` says is indexed but the
 * unioned live set no longer contains. Both sets are assumed already
 * instance-qualified and scoped to the same `(tenant, source)` — the caller's
 * job, not this function's.
 */
export function diffSweepDeletes(
  liveSourceIds: readonly string[],
  indexedSourceIds: readonly string[],
): string[] {
  const live = new Set(liveSourceIds);
  return indexedSourceIds.filter((sourceId) => !live.has(sourceId));
}

export interface SweepPlan {
  /** `DeleteDocument` calls to issue this cycle. Always empty when `skipped`
   *  is `true`. */
  readonly toDelete: string[];
  /** `true` when the incomplete-live-set guard suppressed the whole
   *  delete phase (healing upserts from the containers that DID enumerate
   *  may still have proceeded — that's the caller's concern, not reflected
   *  here). */
  readonly skipped: boolean;
}

/**
 * Convenience combinator: applies the skip guard first, then the diff —
 * the one call a later app-layer stage needs to plan one whole-source
 * sweep's deletes.
 */
export function planSweepDeletes(
  liveSourceIds: readonly string[],
  indexedSourceIds: readonly string[],
  containerOutcomes: readonly ContainerFetchOutcome[],
): SweepPlan {
  if (!canProceedWithSweepDeletes(containerOutcomes)) {
    return { toDelete: [], skipped: true };
  }
  return { toDelete: diffSweepDeletes(liveSourceIds, indexedSourceIds), skipped: false };
}
