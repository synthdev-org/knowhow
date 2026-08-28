// RunDueSyncs — the scheduler's autonomous tick (docs/plans/plan-phase-3.md
// "App use cases and their entry-point status"; "Scheduling — two
// independently-evaluated cadences"). Its only caller is
// `adapters/scheduler/` (a sibling stage's interval-loop driver); it is not
// a public entry point itself.

import { isExcludedFromScheduling } from "../domain/retry-policy.js";
import type { SyncState } from "../domain/sync-state.js";
import {
  listSourceContainers,
  resolveSourceSweepIntervalMs,
  uniqueSourceTenantPairs,
} from "./container-config.js";
import { SyncContainer } from "./sync-container.js";
import { readStatesByRef, refKey } from "./sync-state-scan.js";
import type { ConnectorInstanceConfig, ContainerScheduleConfig } from "./types.js";
import { runWholeSourceSweep, type WholeSourceSweepDeps } from "./whole-source-sweep.js";

export type RunDueSyncsDeps = WholeSourceSweepDeps;

/**
 * Evaluates TWO INDEPENDENT CADENCES on every call:
 *
 * - **Per-container fetch**, evaluated per `(tenant, connector_instance,
 *   container)`: due when the container has never synced (no row, or a
 *   `null` cursor — "first sync") or when `syncIntervalMs` has elapsed
 *   since `lastIncrementalAt` — AND, independently, `nextAttemptAt` (the
 *   backoff delay a prior `ConnectorError` scheduled; `retry-policy.ts`'s
 *   `computeNextAttemptDelayMs`) is either `null` or already in the past. A
 *   container whose backoff hasn't elapsed yet is skipped even if
 *   `syncIntervalMs` alone would otherwise call it due — backoff always
 *   wins over the interval elapsing. A quarantined container is never
 *   scheduled.
 * - **Per-source sweep**, evaluated per `(tenant, source)`: due when any
 *   SCHEDULABLE contributing container's `lastSweepAt` is `null` (never
 *   swept) or at least the source-level sweep cadence (the tightest
 *   configured `sweepIntervalMs` across the source's containers) has
 *   elapsed since it. A container that is quarantined or still
 *   backoff-pending (`isBackoffPending`) cannot make the source sweep-due:
 *   the sweep would skip it anyway (it never advances its own
 *   `lastSweepAt`), so counting its perpetually-stale `lastSweepAt` would
 *   keep the source sweep-due on EVERY tick — re-running full `fetchAll`s
 *   for all healthy sibling containers for the whole backoff window (or
 *   forever, for quarantine). Once a backoff expires, that container's
 *   stale `lastSweepAt` makes the sweep due again immediately.
 *
 * Serialization (at most one sync per `(tenant, connector_instance,
 * container)` at a time) is the caller's (the scheduler adapter's)
 * responsibility — this method assumes it is never invoked concurrently
 * with itself for the same container.
 *
 * A single container/source failing (e.g. a `ConnectorError` propagating
 * out of `SyncContainer`, or a tenant that became unusable between the
 * config load and this tick) does not abort the rest of the tick — "a
 * failing container must never starve other containers or tenants"
 * (spec-connectors.md kernel responsibility #5) — but is always logged
 * (`console.error`) before being swallowed: architecture.md rule 12 requires
 * cross-module port-call failures to be handled explicitly, and a silently
 * eaten exception here means `connector_sync_state` stops advancing with no
 * trace of why.
 */
export class RunDueSyncs {
  private readonly syncContainer: SyncContainer;

  constructor(private readonly deps: RunDueSyncsDeps) {
    this.syncContainer = new SyncContainer(deps);
  }

  async execute(): Promise<void> {
    await this.runDuePerContainerFetches();
    await this.runDuePerSourceSweeps();
  }

  private async runDuePerContainerFetches(): Promise<void> {
    const now = this.deps.clock.now();

    for (const instance of this.deps.instances) {
      // ONE batched read per (tenant, instance) for this scan pass — the
      // exact use `listByInstance` exists for (its port doc: "to avoid N
      // individual `get` calls per configured instance"). A container with
      // no row yet simply isn't in the map (never synced -> first sync).
      // The batch is per PASS, never shared with the sweep pass below:
      // executing a fetch can change a container's state (nextAttemptAt,
      // quarantined), and the sweep-due evaluation must see that.
      const states = await this.deps.syncStateStore.listByInstance(instance.tenantId, instance.connectorInstance);
      const stateByContainer = new Map(states.map((state) => [state.containerKey, state]));

      for (const container of instance.containers) {
        await this.runContainerFetchIfDue(instance, container, stateByContainer.get(container.containerKey) ?? null, now);
      }
    }
  }

  private async runContainerFetchIfDue(
    instance: ConnectorInstanceConfig,
    container: ContainerScheduleConfig,
    state: SyncState | null,
    now: Date,
  ): Promise<void> {
    // Quarantine/backoff gate (retry-policy.ts's isExcludedFromScheduling):
    // a quarantined container, or one with a pending nextAttemptAt still
    // in the future, is never due — skip immediately, before even
    // checking syncIntervalMs.
    if (isExcludedFromScheduling(state, now)) return;

    const isFirstSync = state === null || state.cursor === null;
    const elapsedMs = state?.lastIncrementalAt
      ? now.getTime() - new Date(state.lastIncrementalAt).getTime()
      : Number.POSITIVE_INFINITY;
    const isDueByInterval = isFirstSync || elapsedMs >= container.syncIntervalMs;
    if (!isDueByInterval) return;

    try {
      await this.syncContainer.execute(
        instance.tenantId,
        instance.connectorInstance,
        container.containerKey,
        isFirstSync ? "full" : "incremental",
        { cadence: "fetch" },
      );
    } catch (error) {
      // Isolation: one container's failure must not abort the tick — but it
      // must be observable, or a persistently-failing container just stops
      // advancing with no visible trace (see class doc above).
      console.error("connectors/runtime: per-container fetch failed", {
        tenantId: instance.tenantId,
        connectorInstance: instance.connectorInstance,
        containerKey: container.containerKey,
        error,
      });
    }
  }

  private async runDuePerSourceSweeps(): Promise<void> {
    const now = this.deps.clock.now();

    for (const { tenantId, source } of uniqueSourceTenantPairs(this.deps.instances)) {
      const sweepIntervalMs = resolveSourceSweepIntervalMs(this.deps.instances, tenantId, source);
      if (sweepIntervalMs === undefined) continue; // no configured containers for this source

      const refs = listSourceContainers(this.deps.instances, tenantId, source);
      // ONE batched read per (tenant, instance) for this pass, taken AFTER
      // the fetch pass completed — a fetch this same tick may have set
      // nextAttemptAt/quarantined on a container, and the sweep-due decision
      // must see that fresh state, never a pre-fetch snapshot.
      const stateByRef = await readStatesByRef(this.deps.syncStateStore, tenantId, refs);

      const isDue = refs.some((ref) => {
        const state = stateByRef.get(refKey(ref.connectorInstance, ref.containerKey)) ?? null;
        // A blocked container can't drive sweep due-ness: the sweep would
        // only skip it (recording 'quarantined'/'deferred' — see
        // runWholeSourceSweep), never advance its lastSweepAt, so its stale
        // timestamp would otherwise re-trigger the sweep on every tick and
        // hammer the source's healthy containers with full fetchAlls.
        if (isExcludedFromScheduling(state, now)) return false;
        if (!state?.lastSweepAt) return true; // never swept -> due
        return now.getTime() - new Date(state.lastSweepAt).getTime() >= sweepIntervalMs;
      });
      if (!isDue) continue;

      try {
        // Pass this pass's own `stateByRef` straight through — it's the
        // identical (tenantId, refs) batch runWholeSourceSweep would
        // otherwise re-read itself, and nothing between the read above and
        // this call mutates sync state, so the snapshot is still exactly as
        // fresh (see runWholeSourceSweep's `preloadedGateStates` doc
        // comment). Avoids a second, fully redundant round of
        // listByInstance calls to Postgres on every sweep that fires.
        await runWholeSourceSweep(tenantId, source, this.deps, stateByRef);
      } catch (error) {
        // Same isolation guarantee as the per-container loop above — and
        // the same observability requirement.
        console.error("connectors/runtime: whole-source sweep failed", {
          tenantId,
          source,
          error,
        });
      }
    }
  }
}
