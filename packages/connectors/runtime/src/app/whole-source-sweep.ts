// The whole-source sweep (docs/plans/plan-phase-3.md "Sweep-diff deletion";
// spec-connectors.md "Deletion correctness"). Shared orchestration used by
// BOTH `RunDueSyncs` (per-source sweep cadence) and `TriggerFullSync`
// (unconditional sweep after a forced full sync) — "same logic as
// RunDueSyncs's sweep half" per the plan. Not one of the three named app
// use cases itself; a plain function `SyncContainer`-shaped callers compose.

import type { DocumentIngest } from "@knowhow/indexing";

import type { SyncState } from "../domain/sync-state.js";
import { isExcludedFromScheduling } from "../domain/retry-policy.js";
import { planSweepDeletes, type ContainerFetchOutcome } from "../domain/sweep-diff.js";
import type { SweepResultLabel } from "./sync-metrics.js";
import { listSourceContainers } from "./container-config.js";
import { readInstances } from "./read-instances.js";
import { SyncContainer, type SyncContainerDeps } from "./sync-container.js";
import { readStatesByRef, refKey } from "./sync-state-scan.js";

export interface WholeSourceSweepDeps extends SyncContainerDeps {
  /** The sweep additionally needs `listDocumentRefs` (to compute the
   *  indexed-set side of the diff) beyond `SyncContainer`'s own
   *  `indexDocument`/`deleteDocument` — never `reindexDocument`. */
  readonly documentIngest: Pick<DocumentIngest, "indexDocument" | "deleteDocument" | "listDocumentRefs">;
}

export interface WholeSourceSweepResult {
  /** `true` when the incomplete-live-set skip guard suppressed the whole
   *  delete phase this cycle (healing upserts from containers that DID
   *  enumerate may still have proceeded). */
  readonly skipped: boolean;
  /** Instance-qualified sourceIds actually deleted this cycle (`[]` when
   *  `skipped`). */
  readonly deleted: readonly string[];
  /** Per-`(instance, container)` outcome, keyed `"{connectorInstance}:{containerKey}"`
   *  (a bare `containerKey` alone can collide across two instances of the
   *  same source — spec-connectors.md's own multi-instance collision
   *  concern, applied here to bookkeeping, not just document identity). */
  readonly containerOutcomes: ReadonlyMap<string, ContainerFetchOutcome>;
}

/**
 * Runs one whole-source sweep for `(tenantID, source)`: calls `fetchAll`
 * (via `SyncContainer` in `'full'` mode, `cadence: 'sweep'`) for every
 * configured container across every instance of the source, unions their
 * live (already instance-qualified) sourceId sets, diffs against
 * `listDocumentRefs`, and issues `DeleteDocument` for the difference —
 * unless the incomplete-live-set skip guard says it's unsafe (any
 * contributing container quarantined or erroring this cycle), in which
 * case zero deletes issue but healing upserts from the containers that DID
 * enumerate cleanly have already landed via `SyncContainer` itself.
 *
 * `preloadedGateStates`: an OPTIONAL caller-supplied snapshot to use instead
 * of this function's own `readStatesByRef` call. Only safe when the caller
 * read it immediately before invoking this function with no intervening
 * state-mutating call in between (a `SyncContainer.execute` call would
 * invalidate it) — `RunDueSyncs.runDuePerSourceSweeps` is exactly this
 * shape: it already reads the identical `(tenantID, refs)` batch to decide
 * `isDue` and calls straight through with nothing else running in between,
 * so re-reading here would be a pure duplicate round trip to Postgres.
 * `TriggerFullSync` (the other caller) has no such snapshot and omits this
 * parameter, falling back to the function's own read below.
 */
export async function runWholeSourceSweep(
  tenantID: string,
  source: string,
  deps: WholeSourceSweepDeps,
  preloadedGateStates?: ReadonlyMap<string, SyncState>,
): Promise<WholeSourceSweepResult> {
  const startedAt = deps.clock.now().getTime();
  const report = (result: SweepResultLabel) => deps.metrics?.sweep(source, result, deps.clock.now().getTime() - startedAt);
  try {
    const sweep = await sweepSource(tenantID, source, deps, preloadedGateStates);
    report(sweep.skipped ? "deletes_skipped" : "clean");
    return sweep;
  } catch (error) {
    report("failed");
    throw error;
  }
}

interface ContainerSweepResult {
  outcome: ContainerFetchOutcome;
  liveSourceIds: readonly string[];
  error?: string;
}

/** Runs one container's full sync and classifies it for the sweep's incomplete-live-set guard. */
async function sweepContainer(
  syncContainer: SyncContainer,
  tenantID: string,
  ref: { connectorInstance: string; containerKey: string },
  priorState: SyncState | null,
  deps: WholeSourceSweepDeps,
): Promise<ContainerSweepResult> {
  // Quarantine/backoff gate (retry-policy.ts's isExcludedFromScheduling, the
  // same predicate RunDueSyncs uses): a quarantined or backed-off container
  // must not get an out-of-band fetchAll here. Its live set is unknown this
  // cycle, so it counts toward the incomplete-live-set skip guard, but the
  // reason stays distinguishable: 'quarantined'/'deferred' (never attempted)
  // vs 'errored' (attempted and failed).
  if (isExcludedFromScheduling(priorState, deps.clock.now())) {
    return { outcome: priorState?.quarantined ? "quarantined" : "deferred", liveSourceIds: [] };
  }
  try {
    const result = await syncContainer.execute(tenantID, ref.connectorInstance, ref.containerKey, "full", {
      cadence: "sweep",
    });
    if (result.status !== "ok") {
      // A ConnectorError-driven outcome means fetchAll did not complete cleanly:
      // the live set is incomplete, same as a thrown error.
      return { outcome: "errored", liveSourceIds: [], error: result.lastError };
    }
    // A per-document delivery failure leaves fetchAll un-thrown but the live
    // set incomplete: the failed document would read as "no longer live" and
    // be deleted by the guard below.
    const failed = result.lastDocumentError !== null;
    return {
      outcome: failed ? "errored" : "ok",
      liveSourceIds: result.qualifiedSourceIdsUpserted,
      ...(failed ? { error: result.lastDocumentError } : {}),
    };
  } catch (error) {
    return { outcome: "errored", liveSourceIds: [], error: error instanceof Error ? error.message : String(error) };
  }
}

async function applySweepPlan(
  plan: ReturnType<typeof planSweepDeletes>,
  tenantID: string,
  source: string,
  deps: WholeSourceSweepDeps,
  containerOutcomes: ReadonlyMap<string, ContainerFetchOutcome>,
  errors: Record<string, string>,
): Promise<void> {
  if (plan.skipped) {
    console.warn("connectors/runtime: whole-source sweep skipped its deletes", {
      tenantId: tenantID,
      source,
      containerOutcomes: Object.fromEntries(containerOutcomes),
      errors,
    });
    return;
  }
  for (const sourceID of plan.toDelete) {
    await deps.documentIngest.deleteDocument(tenantID, source, sourceID);
    deps.metrics?.sweepDeleted(source);
  }
}

async function sweepSource(
  tenantID: string,
  source: string,
  deps: WholeSourceSweepDeps,
  preloadedGateStates: ReadonlyMap<string, SyncState> | undefined,
): Promise<WholeSourceSweepResult> {
  const syncContainer = new SyncContainer(deps);
  const refs = listSourceContainers(await readInstances(deps), tenantID, source);

  // ONE batched read per (tenant, instance) for this sweep's gating pass
  // (sync-state-scan.ts) instead of a per-container `get` — unless the
  // caller already has an equally-fresh snapshot (see `preloadedGateStates`'s
  // doc comment above). Taking/reusing the snapshot up front is safe either
  // way: each container's `execute` below only ever writes its OWN row, so
  // no ref's gate state can be changed by a sibling's run within this same
  // sweep. `SyncContainer.execute` still performs its own fresh
  // execution-time read for the run's cursor/counters.
  const gateStates = preloadedGateStates ?? (await readStatesByRef(deps.syncStateStore, tenantID, refs));

  const liveSourceIds: string[] = [];
  const outcomes: ContainerFetchOutcome[] = [];
  const containerOutcomes = new Map<string, ContainerFetchOutcome>();
  /** Why a container failed, for the skipped-deletes log line. */
  const errors = new Map<string, string>();

  for (const ref of refs) {
    const key = refKey(ref.connectorInstance, ref.containerKey);
    const priorState = gateStates.get(key) ?? null;
    const result = await sweepContainer(syncContainer, tenantID, ref, priorState, deps);
    liveSourceIds.push(...result.liveSourceIds);
    outcomes.push(result.outcome);
    containerOutcomes.set(key, result.outcome);
    if (result.error !== undefined) errors.set(key, result.error);
  }

  const indexedRefs = await deps.documentIngest.listDocumentRefs(tenantID, source);
  const indexedSourceIds = indexedRefs.map((ref) => ref.sourceID);

  const plan = planSweepDeletes(liveSourceIds, indexedSourceIds, outcomes);

  await applySweepPlan(plan, tenantID, source, deps, containerOutcomes, Object.fromEntries(errors));

  return { skipped: plan.skipped, deleted: plan.skipped ? [] : plan.toDelete, containerOutcomes };
}
