// Batched sync-state reads for the scheduler's scan passes (RunDueSyncs's
// sweep-due evaluation and runWholeSourceSweep's per-container gate). Each
// scan pass takes ONE `listByInstance` read per distinct `(tenant, instance)`
// among its refs — the exact use the port's own doc comment reserves it for
// ("to avoid N individual `get` calls per configured instance"), where every
// individual `get` is a full tenant-scoped resolve/BEGIN/SET LOCAL/COMMIT
// cycle in the Postgres adapter.
//
// Deliberately a PER-PASS snapshot, never shared ACROSS passes:
// `SyncContainer.execute` mutates state as it runs (nextAttemptAt,
// quarantined, cursor), so each pass that makes scheduling decisions reads
// its own fresh batch. `SyncContainer.execute`'s own execution-time
// `get` (the run's `priorState`) stays an individual read on purpose — it is
// shared with `TriggerFullSync` and must see the freshest possible
// cursor/counters at execution time.
//
// ONE narrow, provably-safe exception: `RunDueSyncs.runDuePerSourceSweeps`
// reads a batch to decide the source is sweep-due, then calls straight into
// `runWholeSourceSweep` with nothing in between that could mutate sync
// state — so that same batch is passed through as `runWholeSourceSweep`'s
// `preloadedGateStates` instead of this module re-reading an identical
// snapshot a second time. This is still "one read per pass," not sharing
// across passes — the isDue decision and the sweep's own gating pass are
// the SAME pass reading the SAME snapshot, just used twice.

import type { SyncState, SyncStateStore } from "../domain/sync-state.js";
import type { SourceContainerRef } from "./container-config.js";

export function refKey(connectorInstance: string, containerKey: string): string {
  return `${connectorInstance}:${containerKey}`;
}

/** Reads every ref's state with one `listByInstance` call per distinct
 *  connector instance among `refs`, keyed by `refKey`. A ref with no row yet
 *  (never synced) is simply absent from the map — callers treat a missing
 *  entry as `null` state, same as `get` returning `null`. */
export async function readStatesByRef(
  syncStateStore: SyncStateStore,
  tenantId: string,
  refs: readonly SourceContainerRef[],
): Promise<Map<string, SyncState>> {
  const stateByRef = new Map<string, SyncState>();
  const instanceKeys = [...new Set(refs.map((ref) => ref.connectorInstance))];
  // One listByInstance call per distinct instance, run CONCURRENTLY — these
  // are independent reads (different connector_instance values), so there is
  // no reason to pay instanceKeys.length round trips serially.
  const statesByInstance = await Promise.all(
    instanceKeys.map((connectorInstance) => syncStateStore.listByInstance(tenantId, connectorInstance)),
  );
  for (const states of statesByInstance) {
    for (const state of states) {
      stateByRef.set(refKey(state.connectorInstance, state.containerKey), state);
    }
  }
  return stateByRef;
}
