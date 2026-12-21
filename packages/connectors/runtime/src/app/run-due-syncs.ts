// RunDueSyncs — the scheduler's autonomous tick (docs/plans/plan-phase-3.md
// "App use cases and their entry-point status"; "Scheduling — two
// independently-evaluated cadences"). Its only caller is
// `adapters/scheduler/` (a sibling stage's interval-loop driver); it is not
// a public entry point itself.

import { isExcludedFromScheduling } from "../domain/retry-policy.js";
import { SingleFlightGuard } from "../domain/single-flight-guard.js";
import type { SyncState } from "../domain/sync-state.js";
import {
  listSourceContainers,
  resolveSourceSweepIntervalMs,
  uniqueSourceTenantPairs,
} from "./container-config.js";
import { readInstances } from "./read-instances.js";
import { ContainerRemovedMidRunError, SyncContainer } from "./sync-container.js";
import { readStatesByRef, refKey } from "./sync-state-scan.js";
import type { ConnectorInstanceConfig, ContainerScheduleConfig } from "./types.js";
import { runWholeSourceSweep, type WholeSourceSweepDeps } from "./whole-source-sweep.js";

export type RunDueSyncsDeps = WholeSourceSweepDeps;

/**
 * How long a per-container fetch guard claim (see `containerFetchGuard`
 * below) is honored before being treated as abandoned. Deliberately far
 * longer than `SingleFlightGuard`'s own 10-minute default, which is tuned
 * for admin-triggered single-container retries (RetryConnectorSync) that are
 * expected to be fast — this class's own doc comment above notes a
 * first-ever `fetchAll` over a huge repo can legitimately take HOURS. A
 * short threshold here would silently let a duplicate launch back in for
 * exactly the long-running syncs this guard exists to protect; 24h is
 * comfortably past any realistic single sync while still eventually
 * self-healing a claim whose `finally` release never ran at all (the same
 * "hangs forever" case `SingleFlightGuard`'s own header comment describes).
 */
const CONTAINER_FETCH_GUARD_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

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
 * DIFFERENT containers/instances/sources within one tick run CONCURRENTLY,
 * never sequentially (bug fix — previously a `for`-loop with a per-iteration
 * `await` meant one slow/large container's sync (e.g. a first-ever
 * `fetchAll` over a huge repo, taking hours given the per-document
 * enrichment pipeline) fully blocked every container declared after it in
 * the same instance's `containers` array from ever being attempted this
 * tick — observed in production as a `code` connector's second container
 * never syncing again after the first container in the same instance
 * started a long-running first sync: `runDuePerContainerFetches`/
 * `runDuePerSourceSweeps` never even reached it, so no failure/backoff state
 * was ever recorded either, making the stuck container indistinguishable
 * from a healthy-but-just-not-due one by its `connector_sync_state` row
 * alone. Each container/source's own work is still fully isolated (own
 * `SyncStateStore` row, own try/catch) so running them concurrently is safe;
 * this fixes ordering-based starvation, not the (separate, larger) fact that
 * `RunDueSyncs.execute()` itself still only resolves once every started
 * fetch/sweep this tick has settled — a single still-running long sync still
 * holds the scheduler's `tickInFlight` guard (`interval-scheduler.ts`) open
 * for its entire duration, which is a distinct, unresolved design question
 * (e.g. a per-tick deadline or fully decoupled fire-and-forget dispatch) left
 * for a future change.
 *
 * A single container/instance/source failing (e.g. a `ConnectorError`
 * propagating out of `SyncContainer`, or a tenant that became unusable
 * between the config load and this tick — including the batched
 * `listByInstance`/`readStatesByRef` reads themselves, not just the fetch
 * these results feed into) does not abort the rest of the tick — "a failing
 * container must never starve other containers or tenants"
 * (spec-connectors.md kernel responsibility #5) — but is always logged
 * (`console.error`) before being swallowed: architecture.md rule 12 requires
 * cross-module port-call failures to be handled explicitly, and a silently
 * eaten exception here means `connector_sync_state` stops advancing with no
 * trace of why. This isolation is per-container inside `runContainerFetchIfDue`,
 * per-instance around each instance's batched read + container loop in
 * `runDuePerContainerFetches`, and per-`(tenant, source)` around the sweep's
 * own batched read + `runWholeSourceSweep` call in `runDuePerSourceSweeps` —
 * three separate try/catch boundaries, because each level's own batched read
 * can independently throw before ever reaching the next level's isolation.
 */
export class RunDueSyncs {
  private readonly syncContainer: SyncContainer;
  /** Defense-in-depth + observability for the dogfood incident this class's
   *  doc comment above describes: this class's own serialization contract
   *  assumes the scheduler never invokes it again for the same container
   *  while a prior tick's `SyncContainer.execute` is still in flight. If
   *  that assumption is ever violated (e.g. a future change reintroduces
   *  early `tickInFlight` release), this stops a second, fully-redundant
   *  execute from actually launching — instead of silently duplicating work
   *  with no trace — and the `console.warn` below gives a concrete signal to
   *  confirm whether the fix above has actually stopped this class of
   *  incident from recurring in production. */
  private readonly containerFetchGuard = new SingleFlightGuard({ staleAfterMs: CONTAINER_FETCH_GUARD_STALE_AFTER_MS });
  /** In-memory, per-process consecutive-failure counters (same accepted
   *  "doesn't survive a process restart or scale past one instance"
   *  limitation `SingleFlightGuard` already documents) for the three
   *  isolation catches below. These failures are deliberately NOT persisted
   *  to `connector_sync_state` — they are infrastructure-level (a batched
   *  read throwing before any single container's own sync even starts), not
   *  a `ConnectorError` from a specific container's own attempt, so writing
   *  one to a container's row would misattribute the failure and could
   *  spuriously advance its `consecutiveFailures`/quarantine accounting.
   *  This counter exists purely so an operator reading the log line can tell
   *  a first-time blip from a persistently-broken instance/source (e.g. the
   *  stale-tenant-after-deletion case this class's doc comment names) —
   *  keyed by a tagged, JSON-encoded tuple (same collision-safe convention
   *  `RetryConnectorSync` already uses) so the three catch sites' keyspaces
   *  can never collide with each other. */
  private readonly failureStreaks = new Map<string, number>();

  constructor(private readonly deps: RunDueSyncsDeps) {
    this.syncContainer = new SyncContainer(deps);
  }

  private recordFailureStreak(key: string): number {
    const streak = (this.failureStreaks.get(key) ?? 0) + 1;
    this.failureStreaks.set(key, streak);
    return streak;
  }

  private clearFailureStreak(key: string): void {
    this.failureStreaks.delete(key);
  }

  async execute(): Promise<void> {
    await this.runDuePerContainerFetches();
    await this.runDuePerSourceSweeps();
  }

  private async runDuePerContainerFetches(): Promise<void> {
    const now = this.deps.clock.now();

    // Every instance, and every container within it, runs CONCURRENTLY
    // (Promise.all, not a sequential for-await loop) — see this class's doc
    // comment above ("DIFFERENT containers/instances/sources ... run
    // CONCURRENTLY") for why a sequential loop starves later containers
    // behind one slow/large earlier one. Each container's own
    // `runContainerFetchIfDue` call already isolates its own failures
    // (try/catch inside it) — but the batched `listByInstance` read below is
    // NOT inside that per-container try/catch, so it needs its own isolation
    // here: an unusable tenant (`withTenantScopedConnection` throwing
    // "cannot access connector sync state: tenant ... is not_found") on ONE
    // instance must not reject the outer `Promise.all` and abort every OTHER
    // instance's still-in-flight fetches for this tick — the same "a failing
    // container must never starve other containers or tenants"
    // (spec-connectors.md kernel responsibility #5) this class already
    // upholds per-container, now upheld per-instance too. Without this, one
    // permanently-broken instance (e.g. a stale tenant_id left in a
    // connector's config after the tenant was deleted/recreated) throws on
    // every tick, which propagates out of `runDuePerContainerFetches`,
    // skips `runDuePerSourceSweeps` entirely for that tick (see `execute`),
    // and — because the scheduler's `tickInFlight` guard
    // (`adapters/scheduler/interval-scheduler.ts`) is released as soon as
    // this rejects — lets the NEXT tick start before OTHER instances'
    // still-running first syncs have had a chance to persist a cursor,
    // re-launching a fresh, fully redundant `SyncContainer.execute` for
    // those containers every tick indefinitely (observed in dogfood:
    // 2026-09-25, a stale `confluence` instance stalled the `code`
    // instance's first sync at its very first page for over 20 minutes).
    const instances = await readInstances(this.deps);
    await Promise.all(
      instances.map(async (instance) => {
        const streakKey = JSON.stringify(["instance", instance.tenantId, instance.connectorInstance]);
        try {
          // ONE batched read per (tenant, instance) for this scan pass — the
          // exact use `listByInstance` exists for (its port doc: "to avoid N
          // individual `get` calls per configured instance"). A container
          // with no row yet simply isn't in the map (never synced -> first
          // sync). The batch is per PASS, never shared with the sweep pass
          // below: executing a fetch can change a container's state
          // (nextAttemptAt, quarantined), and the sweep-due evaluation must
          // see that.
          const states = await this.deps.syncStateStore.listByInstance(instance.tenantId, instance.connectorInstance);
          const stateByContainer = new Map(states.map((state) => [state.containerKey, state]));

          await Promise.all(
            instance.containers.map((container) =>
              this.runContainerFetchIfDue(instance, container, stateByContainer.get(container.containerKey) ?? null, now),
            ),
          );
          this.clearFailureStreak(streakKey);
        } catch (error) {
          // Isolation: one INSTANCE's failure (e.g. `listByInstance` erroring
          // for a tenant that no longer exists) must not abort other
          // instances' concurrent work this tick — but it must be
          // observable, or a persistently-broken instance just stops
          // advancing with no visible trace (architecture.md rule 12). This
          // never touches `connector_sync_state` (see `failureStreaks`'s doc
          // comment) — `consecutiveFailureStreak` is the only signal that
          // distinguishes a one-off blip from a persistently-broken instance.
          console.error("connectors/runtime: per-instance fetch failed", {
            tenantId: instance.tenantId,
            connectorInstance: instance.connectorInstance,
            error,
            consecutiveFailureStreak: this.recordFailureStreak(streakKey),
          });
        }
      }),
    );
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

    // Single-flight guard (see `containerFetchGuard`'s doc comment above) —
    // under normal operation this claim always succeeds, since this method
    // is only ever invoked once per configured container per tick and the
    // guard is released (below) before this same tick's `execute()` call
    // ever returns. A rejected claim means this class's own serialization
    // assumption (doc comment above: "assumes it is never invoked
    // concurrently with itself for the same container") has been violated —
    // stop here rather than actually launching a second, redundant execute.
    const guardKey = JSON.stringify([instance.tenantId, instance.connectorInstance, container.containerKey]);
    if (!this.containerFetchGuard.tryClaim(guardKey, now)) {
      console.warn("connectors/runtime: skipped a redundant per-container fetch launch — a previous execution for this container is still in flight", {
        tenantId: instance.tenantId,
        connectorInstance: instance.connectorInstance,
        containerKey: container.containerKey,
      });
      return;
    }

    const streakKey = JSON.stringify(["container", instance.tenantId, instance.connectorInstance, container.containerKey]);
    try {
      await this.syncContainer.execute(
        instance.tenantId,
        instance.connectorInstance,
        container.containerKey,
        isFirstSync ? "full" : "incremental",
        { cadence: "fetch" },
      );
      this.clearFailureStreak(streakKey);
    } catch (error) {
      if (error instanceof ContainerRemovedMidRunError) {
        // The container was removed on purpose (project disabled/deleted): not a failure, no streak.
        console.info("connectors/runtime: container removed mid-run; sync stopped", { tenantId: instance.tenantId, connectorInstance: instance.connectorInstance, containerKey: container.containerKey });
        return;
      }
      // Isolation: one container's failure must not abort the tick — but it
      // must be observable, or a persistently-failing container just stops
      // advancing with no visible trace (see class doc above). A
      // `ConnectorError` is already captured in `connector_sync_state`
      // (`SyncContainer`'s own `handleConnectorError`) — this catch only
      // ever sees something else, which never touches that table (see
      // `failureStreaks`'s doc comment), so `consecutiveFailureStreak` here
      // is the only durable-ish signal for it.
      console.error("connectors/runtime: per-container fetch failed", {
        tenantId: instance.tenantId,
        connectorInstance: instance.connectorInstance,
        containerKey: container.containerKey,
        error,
        consecutiveFailureStreak: this.recordFailureStreak(streakKey),
      });
    } finally {
      this.containerFetchGuard.release(guardKey);
    }
  }

  private async runDuePerSourceSweeps(): Promise<void> {
    const now = this.deps.clock.now();

    // Every (tenant, source) pair's sweep runs CONCURRENTLY, for the same
    // starvation reason `runDuePerContainerFetches` does above — a
    // sequential loop would let one source's slow `runWholeSourceSweep`
    // block every source declared after it in `uniqueSourceTenantPairs`'s
    // order from ever being evaluated this tick.
    const instances = await readInstances(this.deps);
    await Promise.all(
      uniqueSourceTenantPairs(instances).map(async ({ tenantId, source }) => {
        const sweepIntervalMs = resolveSourceSweepIntervalMs(instances, tenantId, source);
        if (sweepIntervalMs === undefined) return; // no configured containers for this source

        const refs = listSourceContainers(instances, tenantId, source);
        const streakKey = JSON.stringify(["source", tenantId, source]);

        try {
          // ONE batched read per (tenant, instance) for this pass, taken
          // AFTER the fetch pass completed — a fetch this same tick may have
          // set nextAttemptAt/quarantined on a container, and the sweep-due
          // decision must see that fresh state, never a pre-fetch snapshot.
          // Inside the same try as `runWholeSourceSweep` below (not just
          // wrapping the sweep call) — `readStatesByRef` calls
          // `listByInstance` per distinct instance among `refs` and can throw
          // the identical "tenant ... is not_found" error `listByInstance`
          // throws in the fetch pass above, for the identical reason
          // (`runDuePerContainerFetches`'s doc comment above): left
          // uncaught, it would reject this whole (tenant, source) pair's
          // promise and starve every OTHER source's sweep this tick.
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
          if (!isDue) {
            this.clearFailureStreak(streakKey);
            return;
          }

          // Pass this pass's own `stateByRef` straight through — it's the
          // identical (tenantId, refs) batch runWholeSourceSweep would
          // otherwise re-read itself, and nothing between the read above and
          // this call mutates sync state, so the snapshot is still exactly as
          // fresh (see runWholeSourceSweep's `preloadedGateStates` doc
          // comment). Avoids a second, fully redundant round of
          // listByInstance calls to Postgres on every sweep that fires.
          await runWholeSourceSweep(tenantId, source, this.deps, stateByRef);
          this.clearFailureStreak(streakKey);
        } catch (error) {
          // Same isolation guarantee as the per-container/per-instance loops
          // above — and the same observability requirement. Label covers
          // BOTH failure sources inside this try: the batched
          // `readStatesByRef` read above and `runWholeSourceSweep` itself —
          // don't rename this back to something sweep-specific without also
          // narrowing the try, or an on-call engineer chasing a state-read
          // failure (e.g. "tenant ... is not_found") gets misdirected into
          // debugging sweep-diff logic that was never reached. Never touches
          // `connector_sync_state` (see `failureStreaks`'s doc comment) —
          // `consecutiveFailureStreak` is the only signal that distinguishes
          // a one-off blip from a persistently-broken source.
          console.error("connectors/runtime: whole-source sweep pass failed", {
            tenantId,
            source,
            error,
            consecutiveFailureStreak: this.recordFailureStreak(streakKey),
          });
        }
      }),
    );
  }
}
