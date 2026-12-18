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
  const errors: Record<string, string> = {};

  for (const ref of refs) {
    const key = refKey(ref.connectorInstance, ref.containerKey);
    const priorState = gateStates.get(key) ?? null;

    // Quarantine/backoff gate (retry-policy.ts's isExcludedFromScheduling —
    // the same predicate RunDueSyncs's per-container fetch gate uses): a
    // quarantined container, or one with a pending nextAttemptAt still in
    // the future, must block this container's fetchAll here too, not just on
    // the per-container fetch-cadence path — a container that keeps failing
    // shouldn't have a whole-source sweep force an out-of-band retry attempt
    // on every sweep tick. Either way its live set is unknown this cycle, so
    // it counts toward the incomplete-live-set skip guard — but the exact
    // reason is still distinguished for outcomes/logs: 'quarantined' vs
    // 'deferred' (deliberately skipped, never attempted, as opposed to
    // 'errored' — attempted and failed).
    if (isExcludedFromScheduling(priorState, deps.clock.now())) {
      const outcome: ContainerFetchOutcome = priorState?.quarantined ? "quarantined" : "deferred";
      outcomes.push(outcome);
      containerOutcomes.set(key, outcome);
      continue;
    }

    try {
      const result = await syncContainer.execute(tenantID, ref.connectorInstance, ref.containerKey, "full", {
        cadence: "sweep",
      });
      if (result.status === "ok") {
        // A per-document delivery failure (recorded but isolated by
        // `SyncContainer`, per its own doc comment) still leaves the
        // connector's `fetchAll` itself un-thrown — but the resulting live
        // set is incomplete, exactly like a `ConnectorError`: the failed
        // document is still indexed from a prior cycle and would otherwise
        // read as "no longer live" and get deleted by the guard below.
        liveSourceIds.push(...result.qualifiedSourceIdsUpserted);
        const outcome: ContainerFetchOutcome = result.lastDocumentError === null ? "ok" : "errored";
        outcomes.push(outcome);
        containerOutcomes.set(key, outcome);
        if (result.lastDocumentError !== null) errors[key] = result.lastDocumentError;
      } else {
        errors[key] = result.lastError;
        // A ConnectorError-driven outcome (quarantined/rescheduled/retrying)
        // means this container's fetchAll did not complete cleanly this
        // cycle — its live set is incomplete/unknown, same as a thrown error.
        outcomes.push("errored");
        containerOutcomes.set(key, "errored");
      }
    } catch (error) {
      errors[key] = error instanceof Error ? error.message : String(error);
      outcomes.push("errored");
      containerOutcomes.set(key, "errored");
    }
  }

  const indexedRefs = await deps.documentIngest.listDocumentRefs(tenantID, source);
  const indexedSourceIds = indexedRefs.map((ref) => ref.sourceID);

  const plan = planSweepDeletes(liveSourceIds, indexedSourceIds, outcomes);

  if (!plan.skipped) {
    for (const sourceID of plan.toDelete) {
      await deps.documentIngest.deleteDocument(tenantID, source, sourceID);
      deps.metrics?.sweepDeleted(source);
    }
  } else {
    console.warn("connectors/runtime: whole-source sweep skipped its deletes", {
      tenantId: tenantID,
      source,
      containerOutcomes: Object.fromEntries(containerOutcomes),
      errors,
    });
  }

  return { skipped: plan.skipped, deleted: plan.skipped ? [] : plan.toDelete, containerOutcomes };
}
