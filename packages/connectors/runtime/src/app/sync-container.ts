// SyncContainer — the internal work unit (docs/plans/plan-phase-3.md
// "App use cases and their entry-point status"; "At-least-once delivery +
// retry/backoff + ConnectorError handling"; "Sweep-diff deletion"). NOT a
// public entry point — called only by `RunDueSyncs` and `TriggerFullSync`
// (and, for the whole-source sweep's own per-container fetchAll runs, by
// `whole-source-sweep.ts`).

import type { DocumentIngest } from "@knowhow/indexing";
import type { TenantResolver } from "@knowhow/tenancy";

import type { BackfillThrottle } from "../domain/backfill-throttle.js";
import { ConnectorError } from "../domain/connector-error.js";
import { classifyError } from "../domain/error-class.js";
import type { ConnectorInstanceSource } from "../domain/connector-instance-source.js";
import type { DocumentStatusStore } from "../domain/document-status.js";
import type { SyncActivityRecorder, SyncRunStart } from "../domain/sync-activity.js";
import { qualifySourceId } from "../domain/instance-identity.js";
import type { Connector, FetchRequest, FetchResponse } from "../domain/spi.js";
import type { SyncState, SyncStateStore } from "../domain/sync-state.js";
import { nextSyncState, type SyncRunContext } from "../domain/sync-state-transition.js";
import { resolveContainerConfig, type ResolvedContainerConfig } from "./container-config.js";
import { readInstances } from "./read-instances.js";
import { assertTenantUsable } from "./tenant-usability.js";
import type { ConnectorInstanceConfig, ConnectorRegistry, RandomSource, RuntimeClock, SyncMode } from "./types.js";
import type { SyncMetrics } from "./sync-metrics.js";

const DEFAULT_PAGE_LIMIT = 100;

/**
 * Which cadence this run counts as, for `connector_sync_state` bookkeeping
 * purposes only — orthogonal to `mode` (which just picks `fetchChanges` vs
 * `fetchAll`). JUDGMENT CALL (this stage's own design, not a frozen
 * cross-module shape): `mode: 'full'` is used for BOTH a container's very
 * first sync (cursor `null`) AND the whole-source sweep's per-container
 * `fetchAll` healing pass — but only the former should advance
 * `lastIncrementalAt` (the per-container FETCH cadence's own due-ness
 * clock), and only the latter should advance `lastSweepAt` (the per-source
 * SWEEP cadence's clock). Conflating them would let a sweep's `fetchAll`
 * masquerade as a completed incremental sync and silently suppress a
 * genuinely-due per-container fetch, or vice versa. `cadence` (default
 * `'fetch'`) disambiguates which field the terminal page's persist stamps;
 * see `whole-source-sweep.ts` for the `'sweep'` caller.
 */
export type SyncCadence = "fetch" | "sweep";

export interface SyncContainerOptions {
  readonly cadence?: SyncCadence;
}

export interface SyncContainerDeps {
  readonly connectorRegistry: ConnectorRegistry;
  readonly syncStateStore: SyncStateStore;
  /** Only the two delivery methods this use case calls — never
   *  `listDocumentRefs`/`reindexDocument`. `reindexDocument` is ops/model-
   *  swap tooling with no runtime caller (plan-seams.md seam G) — typing
   *  the dependency as a `Pick<>` makes "never call it" a compile-time
   *  guarantee, not just a code-review convention. */
  readonly documentIngest: Pick<DocumentIngest, "indexDocument" | "deleteDocument">;
  /** Per-document sync-outcome tracking (docs/specs/spec-manage-confluence-
   *  index.md Decision 2; docs/plans/plan-manage-confluence-index.md WP2).
   *  Written on every delivery attempt this use case makes for a document,
   *  success or failure — but only ever consulted when `config.source ===
   *  "confluence"` (plan Assumption A2); every other source's sync never
   *  touches this dependency. Optional, mirroring `backfillThrottle` above
   *  — every existing/faked caller that doesn't care about per-document
   *  status tracking (every non-Confluence-focused test in this package:
   *  `whole-source-sweep.test.ts`, `run-due-syncs.test.ts`,
   *  `trigger-full-sync.test.ts`, `retry-connector-sync.test.ts`) keeps
   *  working with no write attempted; production wiring at the composition
   *  root always supplies a real one. */
  readonly documentStatusStore?: DocumentStatusStore;
  readonly tenantResolver: TenantResolver;
  /** Where the current instances come from, read per call (see read-instances.ts). */
  readonly instanceSource: ConnectorInstanceSource;
  /** Env instances used when `instanceSource` fails before its first success. */
  readonly fallbackInstances?: readonly ConnectorInstanceConfig[];
  readonly clock: RuntimeClock;
  /** Injected jitter source for `computeNextAttemptDelayMs` (rule-testing
   *  rule 6 — no non-deterministic waits/values in tests). Required, not
   *  optional, mirroring `clock` above: every real run needs real jitter,
   *  every test needs a fixed/controllable fake. */
  readonly randomSource: RandomSource;
  readonly pageLimit?: number;
  /** The proactive backfill-page-rate throttle (plan-phase-3.md "Scheduler
   *  as a swappable adapter"), consulted once per page before every
   *  `fetchAll` call (never for `fetchChanges` — steady-state incremental
   *  traffic is bounded by `sync_interval`, not this throttle). Optional so
   *  every existing/faked caller that doesn't care about backfill pacing
   *  (most unit tests) keeps working unthrottled; production wiring at the
   *  composition root always supplies a real one. */
  readonly backfillThrottle?: BackfillThrottle;
  readonly metrics?: SyncMetrics;
  /** In-flight run registry for the admin activity view (docs/specs/spec-activity.md).
   *  Optional; every call is best-effort and never affects a sync. */
  readonly syncActivity?: SyncActivityRecorder;
}

export type SyncContainerOutcome =
  | {
      readonly status: "ok";
      /** Instance-qualified sourceIds of every `upsert` event delivered
       *  this run — the whole-source sweep's live-set contribution
       *  (`whole-source-sweep.ts`); ignored by ordinary per-container
       *  fetch-cadence callers. */
      readonly qualifiedSourceIdsUpserted: readonly string[];
      /** Non-null when at least one per-document `indexDocument`/
       *  `deleteDocument` call failed this run (see `deliverPageEvents`'s
       *  per-document failure isolation) even though the connector's own
       *  `fetchAll`/`fetchChanges` completed without throwing a
       *  `ConnectorError`. `status: "ok"` alone does NOT mean this run's
       *  live-set is complete — `whole-source-sweep.ts` must treat a
       *  non-null value here the same as a `ConnectorError` for the
       *  sweep-diff incomplete-live-set guard (sweep-diff.ts's own "completed
       *  its fetchAll cleanly" invariant), or a document that transiently
       *  failed to index gets silently deleted on the next sweep despite
       *  still existing at the source. */
      readonly lastDocumentError: string | null;
    }
  | {
      readonly status: "quarantined" | "rescheduled" | "retrying";
      readonly lastError: string;
    };

/**
 * Runs one container's paging loop for one `SyncContainer.execute` call:
 * pages `fetchChanges`/`fetchAll` (mode-dependent) until `hasMore: false`,
 * delivering each page's events to `indexing/app` and persisting the
 * returned cursor AFTER delivery (never before — at-least-once delivery,
 * plan-phase-3.md "At-least-once delivery"). Per-document failure
 * isolation: one document's `indexDocument`/`deleteDocument` call throwing
 * is recorded (`lastError`) and skipped, never aborts the page or the
 * container sync. A thrown `ConnectorError` from the connector itself
 * (not a per-document failure) is dispatched through the domain's
 * retry/backoff policy and ends this run early with the resulting
 * quarantine/reschedule/retry state persisted.
 */
const FENCE_EVERY = 50;

/** The container was removed or re-keyed while its sync ran. An expected stop, not a sync failure. */
export class ContainerRemovedMidRunError extends Error {
  constructor(connectorInstance: string, containerKey: string) {
    super(`SyncContainer: container "${containerKey}" of instance "${connectorInstance}" was removed mid-run; sync aborted`);
    this.name = "ContainerRemovedMidRunError";
  }
}
/** A throttled full pass older than this restarts at page 0: its snapshot is too stale to
 *  trust for the sweep's delete diff (a doc added since would look deleted). */
const FULL_RESUME_MAX_AGE_MS = 12 * 3_600_000;

export class SyncContainer {
  constructor(private readonly deps: SyncContainerDeps) {}

  // Where a budget-throttled `mode: 'full'` pass stopped, plus every id it had already upserted
  // (the sweep deletes whatever the final outcome does not list, so a resumed run must carry the
  // earlier pages' ids). shortcut: in-memory like InMemoryBackfillThrottle, so a restart starts the
  // pass over; persist it in connector_sync_state if passes must survive restarts.
  private readonly fullRunResume = new Map<string, { cursor: string; sourceIds: string[]; savedAtMs: number }>();

  private takeFullRunResume(key: string): { cursor: string; sourceIds: string[] } | undefined {
    const saved = this.fullRunResume.get(key);
    this.fullRunResume.delete(key);
    if (saved === undefined || this.deps.clock.now().getTime() - saved.savedAtMs > FULL_RESUME_MAX_AGE_MS) {
      return undefined;
    }
    return saved;
  }

  /** Clears a prior failure row (touches existing failing rows only); a write failure is logged, never thrown. */
  private async clearDocumentFailure(tenantID: string, source: string, qualifiedSourceId: string): Promise<void> {
    try {
      await this.deps.documentStatusStore?.recordSuccessIfFailing({
        tenantId: tenantID,
        source,
        sourceId: qualifiedSourceId,
        attemptedAt: this.deps.clock.now().toISOString(),
      });
    } catch (statusError) {
      this.deps.metrics?.documentStatusWriteFailure?.(source, "clear");
      console.error("connectors: document status clear failed", { tenantId: tenantID, source, sourceId: qualifiedSourceId, error: statusError });
    }
  }

  /** Per-document status tracking (Decision 2/Assumption A2) — every attempt for
   *  Confluence, failures only (plus clearing a prior failure) for other sources
   *  (spec-connector-health.md diagnostic amendment, decision d), and isolated in its OWN try/catch so a write failure
   *  here can never mislabel an already-successful index as failed, nor
   *  abort the rest of this page's deliveries. `sourceId` is the QUALIFIED
   *  id — the same identity `documents.source_id` upserts on (Decision 2's
   *  own text), which is what lets WP3's later report-read merge the two
   *  module-owned reads by a shared key. Shared by both the upsert-success
   *  and upsert-failure call sites in `execute` below — they differ only in
   *  `success`/`error`. */
  private async recordDocumentStatusAttempt(
    tenantID: string,
    config: { readonly source: string },
    containerKey: string,
    qualifiedSourceId: string,
    document: { readonly title: string | null; readonly metadata?: Record<string, unknown> },
    success: boolean,
    error: string | null,
  ): Promise<void> {
    const store = this.deps.documentStatusStore;
    if (!store) {
      return;
    }
    // Confluence tracks every attempt (its page report needs successes too); every other source
    // records failures only and clears one on a later success, bounding write volume.
    const trackAll = config.source === "confluence";
    if (success && !trackAll) {
      await this.clearDocumentFailure(tenantID, config.source, qualifiedSourceId);
      return;
    }
    try {
      await store.recordAttempt({
        tenantId: tenantID,
        source: config.source,
        sourceId: qualifiedSourceId,
        containerKey,
        spaceKey: (document.metadata?.spaceKey as string | undefined) ?? null,
        title: document.title,
        attemptedAt: this.deps.clock.now().toISOString(),
        success,
        error,
      });
    } catch (statusError) {
      this.deps.metrics?.documentStatusWriteFailure?.(config.source, "record");
      console.error("connectors: document status write failed", {
        tenantId: tenantID,
        source: config.source,
        sourceId: qualifiedSourceId,
        error: statusError,
      });
    }
  }

  /** Extracted from `execute`'s `ConnectorError` catch branch (S3776):
   *  dispatches the domain's retry/backoff policy, persists the resulting
   *  sync-state write, and maps `retryAction` to the outcome status this
   *  run returns. Always returns immediately after — never resumes the
   *  paging loop — so passing `priorState` by value (rather than the
   *  mutable run-local binding) is safe here. */
  private async handleConnectorError(
    priorState: SyncState | null,
    runContext: () => SyncRunContext,
    error: ConnectorError,
    source: string,
  ): Promise<SyncContainerOutcome> {
    // The transition owns the whole decision: retry-policy dispatch,
    // progress-aware failure counting (a run that delivered pages before
    // failing does not march toward quarantine), and which cursor
    // survives the failure — the local run cursor for incremental mode
    // (already-persisted page progress must not be rolled back), the
    // prior incremental WATERMARK for an interrupted 'full'/sweep run
    // (a mid-enumeration full-mode cursor must never clobber it — see
    // sync-state-transition.ts's connector-error branch).
    const { write, retryAction } = nextSyncState(priorState, runContext(), {
      type: "connector-error",
      errorKind: error.kind,
      errorMessage: error.message,
      ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
    });
    await this.deps.syncStateStore.upsert(write);

    let status: "quarantined" | "rescheduled" | "retrying";
    if (retryAction === "quarantine") {
      status = "quarantined";
    } else if (retryAction === "reschedule") {
      status = "rescheduled";
    } else {
      status = "retrying";
    }
    const rateLimited = error.kind === "rate_limited" && status !== "quarantined";
    this.deps.metrics?.syncRun(source, rateLimited ? "rate_limited" : status === "quarantined" ? status : "rescheduled");
    return { status, lastError: error.message };
  }

  /** Extracted from `execute`'s per-page delivery loop (S3776): delivers
   *  every event in one page to `indexing/app`, recording per-document
   *  status attempts as it goes. Mutates `qualifiedSourceIdsUpserted` in
   *  place (run-scoped accumulator) and returns the updated
   *  `lastDocumentError` — which deliberately is NOT reset per page, so a
   *  later error-free page still carries an earlier page's error forward
   *  into its `nextSyncState` write, unchanged from the pre-extraction
   *  behaviour. */
  private async deliverPageEvents(
    page: FetchResponse,
    tenantID: string,
    config: ResolvedContainerConfig,
    containerKey: string,
    connectorInstance: string,
    qualifiedSourceIdsUpserted: string[],
    lastDocumentError: string | null,
    counts: { delivered: number; failed: number },
    runId: string | null,
  ): Promise<string | null> {
    let currentLastDocumentError = lastDocumentError;
    for (const [index, event] of page.events.entries()) {
      const bareSourceId = event.type === "upsert" ? event.document.sourceId : event.sourceId;
      const qualifiedSourceId = qualifySourceId(connectorInstance, bareSourceId);

      // Write-time fence (spec-projects D11): a container removed or re-keyed
      // mid-run (project disabled/purged) must stop writing at once, so a purge
      // can't be followed by a stray document. Outside the try so it aborts the
      // run instead of becoming a document error. Re-read at the page start and
      // every FENCE_EVERY events: the list can span every project source, so a
      // per-document read would make a big sync's cost scale with the project count.
      if (index % FENCE_EVERY === 0) {
        const current = resolveContainerConfig(await readInstances(this.deps), connectorInstance, containerKey);
        if (!current || current.tenantId !== tenantID) {
          throw new ContainerRemovedMidRunError(connectorInstance, containerKey);
        }
      }

      try {
        if (event.type === "upsert") {
          await this.deps.documentIngest.indexDocument({
            tenantId: tenantID,
            source: config.source,
            sourceID: qualifiedSourceId,
            sourceUrl: event.document.sourceUrl,
            title: event.document.title,
            content: event.document.content,
            format: event.document.format,
            assertedAt: event.document.assertedAt,
            metadata: event.document.metadata,
            contextDefaults: config.contextDefaults,
            containerKey,
          });
          qualifiedSourceIdsUpserted.push(qualifiedSourceId);
          await this.recordDocumentStatusAttempt(
            tenantID,
            config,
            containerKey,
            qualifiedSourceId,
            event.document,
            true,
            null,
          );
        } else {
          // Deletes never record an attempt (the page left scope, not a sync outcome), but a
          // successful delete clears an earlier failure row so the failing list can't keep a
          // document that no longer exists.
          await this.deps.documentIngest.deleteDocument(tenantID, config.source, qualifiedSourceId);
          await this.clearDocumentFailure(tenantID, config.source, qualifiedSourceId);
        }
        counts.delivered += 1;
        this.activityDocument(runId, "delivered");
        this.deps.metrics?.document?.(config.source, "delivered");
      } catch (documentError) {
        // Unchanged: this catch already covered both branches before this
        // WP — a delete failure lands here exactly as it did before, with
        // no recordAttempt call.
        const message = documentError instanceof Error ? documentError.message : String(documentError);
        // Name the failing document: the stored error is the only trace an admin gets of which one.
        currentLastDocumentError = `${qualifiedSourceId}: ${message}`;
        counts.failed += 1;
        this.activityDocument(runId, "failed");
        this.deps.metrics?.document?.(config.source, "failed");
        // Classify the raw message, not the sourceId-prefixed one stored for admins.
        this.deps.metrics?.documentFailure?.(config.source, classifyError(message) ?? "persistent");
        if (event.type === "upsert") {
          await this.recordDocumentStatusAttempt(
            tenantID,
            config,
            containerKey,
            qualifiedSourceId,
            event.document,
            false,
            message,
          );
        }
      }
    }
    return currentLastDocumentError;
  }

  /** Extracted from `execute`'s per-page loop head (S3776): the proactive
   *  backfill throttle check (plan-phase-3.md "Scheduler as a swappable
   *  adapter") — only `fetchAll` ("full" mode) draws on the per-(tenant,
   *  instance, container) pages-per-hour budget; steady-state `fetchChanges`
   *  is never throttled, so `mode`/`backfillThrottle`-presence are checked
   *  HERE (not by the caller) to keep that guard out of `execute`'s own
   *  cognitive complexity too. Returns the "rescheduled" outcome to return
   *  from `execute` immediately when the budget is exhausted, or `null` when
   *  the page is allowed to proceed (including when this run isn't
   *  throttled at all). */
  private async checkBackfillThrottle(
    mode: SyncMode,
    tenantID: string,
    connectorInstance: string,
    containerKey: string,
    config: ResolvedContainerConfig,
    priorState: SyncState | null,
    runContext: () => SyncRunContext,
  ): Promise<SyncContainerOutcome | null> {
    if (mode !== "full" || !this.deps.backfillThrottle) {
      return null;
    }
    const allowed = this.deps.backfillThrottle.tryConsumePage(
      { tenantId: tenantID, connectorInstance, containerKey },
      config.backfillMaxPagesPerHour,
      this.deps.clock.now(),
    );
    if (allowed) {
      return null;
    }
    const message =
      `SyncContainer: backfill page budget exhausted for container "${containerKey}" ` +
      `(limit ${config.backfillMaxPagesPerHour} pages/hour) — resuming on a later attempt`;
    // Budget exhaustion is scheduling noise, not a failure signal — the
    // transition carries every health/backoff field forward unchanged (see
    // the event's doc in sync-state-transition.ts).
    const { write } = nextSyncState(priorState, runContext(), {
      type: "backfill-budget-exhausted",
      message,
    });
    await this.deps.syncStateStore.upsert(write);
    this.deps.metrics?.syncRun(config.source, "budget_exhausted");
    return { status: "rescheduled", lastError: message };
  }

  /** Extracted from `execute`'s per-page loop body (S3776): fetches one page
   *  (`fetchAll` for "full" mode, `fetchChanges` otherwise) and, on a thrown
   *  `ConnectorError`, dispatches straight to `handleConnectorError` and
   *  hands back its outcome instead of the page — `execute` just checks
   *  which branch of the returned union it got. Any non-`ConnectorError`
   *  throw is rethrown unchanged, same as before this extraction. */
  private async fetchPageOrHandleError(
    mode: SyncMode,
    connector: Connector,
    request: FetchRequest,
    priorState: SyncState | null,
    runContext: () => SyncRunContext,
    source: string,
  ): Promise<{ page: FetchResponse } | { outcome: SyncContainerOutcome }> {
    try {
      const page = mode === "full" ? await connector.fetchAll(request) : await connector.fetchChanges(request);
      return { page };
    } catch (error) {
      if (!(error instanceof ConnectorError)) throw error;
      return { outcome: await this.handleConnectorError(priorState, runContext, error, source) };
    }
  }

  private activityBegin(run: SyncRunStart): string | null {
    try {
      return this.deps.syncActivity?.begin(run) ?? null;
    } catch {
      return null;
    }
  }

  private activityPage(runId: string | null): void {
    try {
      if (runId !== null) this.deps.syncActivity?.pageDelivered(runId);
    } catch {
      // best-effort
    }
  }

  private activityDocument(runId: string | null, outcome: "delivered" | "failed"): void {
    try {
      if (runId !== null) this.deps.syncActivity?.documentProcessed(runId, outcome);
    } catch {
      // best-effort
    }
  }

  private activityEnd(runId: string | null): void {
    try {
      if (runId !== null) this.deps.syncActivity?.end(runId);
    } catch {
      // best-effort
    }
  }

  async execute(
    tenantID: string,
    connectorInstance: string,
    containerKey: string,
    mode: SyncMode,
    options?: SyncContainerOptions,
  ): Promise<SyncContainerOutcome> {
    const cadence: SyncCadence = options?.cadence ?? "fetch";

    // Tenant gating FIRST — before the connector is even looked up (kernel
    // responsibility #7; mirrors indexing/app's IndexDocument checking
    // TenantResolver before touching its own store).
    await assertTenantUsable(this.deps.tenantResolver, tenantID, `sync container "${containerKey}"`);

    const config = resolveContainerConfig(await readInstances(this.deps), connectorInstance, containerKey);
    if (!config) {
      throw new Error(
        `SyncContainer: no configured container "${containerKey}" for connector instance "${connectorInstance}"`,
      );
    }
    if (config.tenantId !== tenantID) {
      throw new Error(
        `SyncContainer: connector instance "${connectorInstance}" is configured for tenant "${config.tenantId}", not "${tenantID}"`,
      );
    }

    const connector = this.deps.connectorRegistry.get(config.source);
    if (!connector) {
      throw new Error(`SyncContainer: no registered Connector for source "${config.source}"`);
    }

    // Mutable, NOT the single initial snapshot: the page-success branch
    // below re-points this at what it just wrote after every page, so a
    // LATER transition in the same run (e.g. `backfill-budget-exhausted`
    // carrying `nextAttemptAt` forward) sees this run's own earlier writes
    // instead of resurrecting a stale pre-run value. Without this, a run
    // that clears `nextAttemptAt` via page-success and is then throttled by
    // the backfill budget would silently revert that clear back to the
    // original (possibly still-future) pre-run `nextAttemptAt`.
    let priorState = await this.deps.syncStateStore.get(tenantID, connectorInstance, containerKey);

    const resumeKey = [tenantID, connectorInstance, containerKey, cadence].join("\u0000");
    const resume = mode === "full" ? this.takeFullRunResume(resumeKey) : undefined;
    let cursor = mode === "full" ? (resume?.cursor ?? null) : (priorState?.cursor ?? null);
    let hasMore = true;
    let pagesDeliveredThisRun = 0;
    const qualifiedSourceIdsUpserted: string[] = resume ? [...resume.sourceIds] : [];
    let lastDocumentError: string | null = null;
    const documentCounts = { delivered: 0, failed: 0 };

    // Every sync-state persist below routes through the domain's single
    // transition function (`nextSyncState`, sync-state-transition.ts) — this
    // use case never hand-assembles a `SyncStateWrite` row itself, so the
    // carry-forward/counter/invariant decisions live in exactly one place.
    const runContext = (): SyncRunContext => ({
      tenantId: tenantID,
      connectorInstance,
      containerKey,
      mode,
      cadence,
      runCursor: cursor,
      madeProgress: pagesDeliveredThisRun > 0,
      documentsDelivered: documentCounts.delivered,
      documentsFailed: documentCounts.failed,
      now: this.deps.clock.now(),
      randomFraction: () => this.deps.randomSource.next(),
    });

    const runId = this.activityBegin({
      tenantId: tenantID,
      connectorInstance,
      containerKey,
      source: config.source,
      mode,
      cadence,
      startedAt: this.deps.clock.now().toISOString(),
    });
    try {
      while (hasMore) {
        // Proactive backfill throttle (plan-phase-3.md "Scheduler as a
        // swappable adapter") — only `fetchAll` ("full" mode: first sync +
        // sweep healing) draws on the per-(tenant, instance, container)
        // pages-per-hour budget; steady-state `fetchChanges` is bounded by
        // `sync_interval` instead and is never throttled here. Checked
        // BEFORE the page is fetched, so a denied attempt never calls the
        // connector at all.
        const throttled = await this.checkBackfillThrottle(
          mode,
          tenantID,
          connectorInstance,
          containerKey,
          config,
          priorState,
          runContext,
        );
        if (throttled) {
          if (mode === "full" && cursor !== null) {
            this.fullRunResume.set(resumeKey, {
              cursor,
              sourceIds: qualifiedSourceIdsUpserted,
              savedAtMs: this.deps.clock.now().getTime(),
            });
          }
          return throttled;
        }

        const request: FetchRequest = {
          tenantId: tenantID,
          containerKey,
          cursor,
          limit: this.deps.pageLimit ?? DEFAULT_PAGE_LIMIT,
        };

        const fetchResult = await this.fetchPageOrHandleError(mode, connector, request, priorState, runContext, config.source);
        if ("outcome" in fetchResult) {
          return fetchResult.outcome;
        }
        const page = fetchResult.page;

        // Deliver first, persist cursor after (at-least-once delivery). Per-
        // document failure isolation: one bad document is recorded and
        // skipped, never aborts the page or the container sync.
        lastDocumentError = await this.deliverPageEvents(
          page,
          tenantID,
          config,
          containerKey,
          connectorInstance,
          qualifiedSourceIdsUpserted,
          lastDocumentError,
          documentCounts,
          runId,
        );

        const pageSuccessCtx = runContext();
        const { write } = nextSyncState(priorState, pageSuccessCtx, {
          type: "page-success",
          pageCursor: page.cursor,
          isTerminalPage: !page.hasMore,
          lastDocumentError,
        });
        await this.deps.syncStateStore.upsert(write);
        // Re-point `priorState` at what this page just wrote (see its
        // declaration above) so a later transition in this same run sees this
        // page's fields — most importantly, its cleared `nextAttemptAt` —
        // instead of the run's original pre-loop snapshot. `cursor` is
        // deliberately EXCLUDED from this update and pinned to the original
        // `priorState.cursor`: `survivingCursor` (sync-state-transition.ts)
        // depends on `priorState.cursor` staying the true pre-run watermark
        // for `mode: 'full'` — it must never observe this run's own
        // mid-enumeration `event.pageCursor`, which is tracked separately via
        // `ctx.runCursor`/the local `cursor` variable below.
        priorState = { ...write, cursor: priorState?.cursor ?? null, updatedAt: pageSuccessCtx.now.toISOString() };

        pagesDeliveredThisRun += 1;
        this.activityPage(runId);
        cursor = page.cursor;
        hasMore = page.hasMore;
      }

      this.deps.metrics?.syncRun(config.source, lastDocumentError === null ? "ok" : "document_error");
      return { status: "ok", qualifiedSourceIdsUpserted, lastDocumentError };
    } finally {
      this.activityEnd(runId);
    }
  }
}
