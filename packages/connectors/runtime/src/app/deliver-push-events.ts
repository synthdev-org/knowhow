/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// #lizard forgives global
// DeliverPushEvents — the inbox drain-loop tick (spec-webhook-connector.md
// "Durable inbox — what `202` means"; plan-deliver-webhook-connector.md
// Phase 1b). Its only future caller is `adapters/scheduler/`'s
// `IntervalScheduler`, wired at Phase 4's composition root exactly the way
// `RunDueSyncs.execute` is wired today (`IntervalSchedulerOptions
// .runDueSyncs`) — this is why `execute()` below takes NO arguments, mirrors
// `RunDueSyncs.execute(): Promise<void>` exactly, and swallows one
// container's failure rather than letting it abort the whole tick (the same
// per-container isolation guarantee `RunDueSyncs.runDuePerContainerFetches`
// already provides for the poll path — spec-connectors.md kernel
// responsibility #5).
//
// Unlike `RunDueSyncs` (which discovers its containers from composition-root
// CONFIG — `this.deps.instances`), this use case has no config to consult:
// webhook containers are created at runtime through the management plane,
// not YAML (spec-webhook-connector.md "Container config"). It instead asks
// `PushInboxStore.listPendingContainerRefs` — its OWN table — which
// `(tenant, containerRef)` pairs currently have anything queued, then
// processes each one's due rows via `claimDue`, sequentially, one container
// at a time (see `push-inbox-store.ts`'s doc comments for why that alone is
// enough to satisfy "serialized per (tenant, container_ref)" — there is no
// concurrency within one tick to begin with).
//
// JUDGMENT CALL — failure classification (this phase's own design choice,
// not a frozen cross-module shape): every `indexDocument`/`deleteDocument`
// failure at delivery time is classified as retry-policy.ts's `'transient'`
// `ConnectorErrorKind`. Push delivery has no connector to report `'auth'`/
// `'permanent'`/`'rate_limited'` distinctions — those kinds describe FETCH
// failures a `Connector` implementation throws; here the only possible
// failure is `indexing/app` itself rejecting the write, which carries no
// such classification. Treating it as `'transient'` is what makes the
// EXISTING `TRANSIENT_FAILURE_QUARANTINE_CEILING`-driven park behavior (spec:
// "after the same consecutive_failures-style ceiling the pull path uses
// (default 10), the row is parked") apply here VERBATIM, with no parallel
// ceiling invented for the push path.
//
// JUDGMENT CALL — one counter, not three (this phase's own design choice):
// `SyncState` tracks THREE distinct counters (`consecutiveFailures`,
// `consecutiveReschedules`, `consecutiveErrorRuns`) because a pull sync is a
// multi-page RUN that can make partial progress before failing
// (`sync-state-transition.ts`'s progress-aware reset). A push-inbox row has
// no such concept — it is exactly one document, one delivery attempt, one
// outcome — so this use case feeds the SAME `attempts` counter into all
// three of `decideOutcomeForError`'s `ErrorCountersBefore` fields. This is
// safe: `consecutiveReschedules`/`consecutiveErrorRuns` only diverge from
// `consecutiveFailures` in `retry-policy.ts` to handle hint-less
// `rate_limited` reschedules and progress-aware resets, respectively —
// NEITHER case can occur here (there is no `rate_limited` kind in play, and
// there is no "made progress" branch for a single-document delivery).

import type { ContextDefaults, DocumentIngest } from "@knowhow/indexing";
import { TimeoutError, withTimeout } from "@knowhow/timeouts";

import {
  computeNextAttemptDelayMs,
  decideOutcomeForError,
  type RetryAction,
} from "../domain/retry-policy.js";
import {
  PARKED_NEXT_ATTEMPT_AT,
  type PendingContainerRef,
  type PushInboxRow,
  type PushInboxStore,
  pushRowSourceId,
} from "../domain/push-inbox-store.js";
import { qualifySourceId } from "../domain/instance-identity.js";
import { SingleFlightGuard } from "../domain/single-flight-guard.js";
import {
  DEFAULT_SOURCED_DRAIN_CAP,
  DEFAULT_SOURCED_ROW_TIMEOUT_MS,
  type SourcedPushSource,
} from "../domain/sourced-push-source.js";
import type { RandomSource, RuntimeClock } from "./types.js";

export interface DeliverPushEventsDeps {
  readonly pushInboxStore: PushInboxStore;
  /** Only the two delivery methods this use case calls — never
   *  `listDocumentRefs`/`reindexDocument` (mirrors
   *  `SyncContainerDeps.documentIngest`'s exact `Pick<>` typing and its
   *  reasoning: those two are ops/model-swap tooling with no runtime
   *  caller). */
  readonly documentIngest: Pick<DocumentIngest, "indexDocument" | "deleteDocument">;
  /**
   * Re-resolves fact-context defaults from the CURRENT `webhook_container`
   * config at delivery time — injected as a plain callback because
   * `connectors/runtime` must not import `connectors/webhook` (architecture
   * rule 7; this module's only edge to that one is THROUGH this callback,
   * wired for real at Phase 4's composition root). Called once per container
   * per tick (not once per row) — every row belonging to the same
   * `containerRef` in one drain pass shares one resolution, since nothing
   * about the container's config can change mid-tick. Never cached across
   * ticks: spec-webhook-connector.md "Durable inbox" — "Fact-context
   * defaults are NOT snapshotted into the row; the drain loop re-resolves
   * them from `webhook_container` at delivery time, so a config fix applies
   * to queued events too."
   */
  readonly resolveContextDefaults: (containerRef: string) => Promise<ContextDefaults>;
  readonly clock: RuntimeClock;
  /** Injected jitter source for `computeNextAttemptDelayMs` (rule-testing
   *  rule 6 — no non-deterministic waits/values in tests), the exact same
   *  contract `SyncContainerDeps.randomSource` already establishes. */
  readonly randomSource: RandomSource;
  /** Feeds `connectors_webhook_inbox_drain_lag_seconds` (a later phase's
   *  concern to actually register as an OTel histogram) — called once per
   *  container visited this tick with a due row, given the AGE (in seconds)
   *  of the oldest due row for that container, per
   *  spec-webhook-connector.md's Observability section. */
  readonly onInboxDrainTick: (ageSeconds: number, tenantId: string, containerRef: string) => void;
  /** Feeds `connectors_webhook_inbox_parked_total` — called once per row
   *  that is parked: `failures_ceiling` (crossed
   *  `TRANSIENT_FAILURE_QUARANTINE_CEILING`, indexing is failing) or
   *  `scopes_rejected` (failed the delivery-time scopes check, never retried). */
  readonly onRowParked: (tenantId: string, containerRef: string, reason: ParkReason) => void;
  /** Health-surface bridge (spec-webhook-connector.md "Durable inbox" — the
   *  container's "last delivered" half). Called once per successfully
   *  delivered row, AFTER the row's own inbox delete already committed, and
   *  AWAITED before `deliverOne` considers that row's delivery complete —
   *  so a caller polling for "delivery done" via the row's own
   *  disappearance (`parkedCount`/inbox emptiness) can never observe that
   *  before the corresponding bookkeeping write has actually committed.
   *  Deliberately a plain callback, never a direct call into
   *  `connectors/webhook` — that module must not be a dependency of
   *  `connectors/runtime` (architecture rule 7; the composition root wires
   *  this to `WebhookContainerStore.recordDelivered`, the same pattern
   *  `resolveContextDefaults` already establishes for the reverse edge).
   *  May return `Promise<void>` or `void`; either way the composition root
   *  is responsible for catching its own errors internally (never letting
   *  the returned promise reject) — a bookkeeping failure must never abort
   *  a drain tick already past the row's own delete/reschedule, per this
   *  callback's `main.ts` wiring doc comment. Optional and defaulted to a
   *  no-op — every existing caller/test that doesn't care about the health
   *  surface is unaffected. */
  readonly onDeliverySucceeded?: (tenantId: string, containerRef: string, at: string) => Promise<void> | void;
  /** Same bridge, the "last error" half — called on EVERY delivery failure
   *  (not just the one that crosses the park ceiling; contrast with
   *  `onRowParked`, which only fires once, on park). Awaited for
   *  consistency with `onDeliverySucceeded` (no bookkeeping write is ever
   *  left in flight when `handleDeliveryFailure` returns), same
   *  never-let-it-reject contract. Optional, defaulted to a no-op. */
  readonly onDeliveryError?: (tenantId: string, containerRef: string, error: string, at: string) => Promise<void> | void;
  /** Sources registered for `IngestSourcedPushEvent` (spec-agent-notes.md
   *  D3). Rows of these sources get a per-container drain cap, a per-row
   *  `documentIngest` timeout and a delivery-time scopes check; every other
   *  row is handled exactly as before. */
  readonly sourcedSources?: readonly SourcedPushSource[];
  /** Retention sweep run at the end of every tick (see
   *  `PurgeParkedPushEvents`); failures never abort the tick. */
  readonly purgeParked?: { execute(): Promise<void> };
  /** A delete row reached DocumentIngest: seconds from receipt to delivery, so "queued" and "erased" can be told apart. Never throws into delivery. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  readonly onDeleteDelivered?: (seconds: number, source: string, visibility: string) => void;
  /** `connectors_push_inbox_deliver_lag_seconds{source,visibility}`: seconds from `receivedAt` to a successful delivery
   *  of an upsert row (spec-shared-memory.md finding 11; watches the 2-minute promise). Never fired on failure or park. */
  readonly onDeliverLag?: (seconds: number, source: string, visibility: string) => void;
  /** Debug counter hook: a sourced container claimed its per-tick cap, so a backlog needs further ticks (R22). */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  readonly onTickCapped?: (tenantId: string, containerRef: string) => void;
  /** A sourced row's per-row `documentIngest` timeout fired (a hung ingest, as opposed to one that threw). */
  readonly onDeliveryTimeout?: (source: string) => void;
  /** One call per row attempt outcome (`connectors_push_deliveries_total{source,outcome}`): delivered, rescheduled for retry, or parked. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  readonly onDeliveryOutcome?: (source: string, outcome: PushDeliveryOutcome) => void;
}

export type PushDeliveryOutcome = "delivered" | "retried" | "parked";

export type ParkReason = "failures_ceiling" | "scopes_rejected" | "visibility_missing" | "group_invalid";

/** Stored as `last_error` when a sourced row fails the delivery-time scopes check. */
export const SCOPES_REJECTED_ERROR = "scopes_rejected";
/** Stored as `last_error` when a sourced upsert row has a missing/invalid visibility or owner at delivery. */
export const VISIBILITY_REJECTED_ERROR = "visibility_missing";
/** Stored as `last_error` when a `group` row names a group that is gone or whose owner is no longer a member at delivery. */
export const GROUP_REJECTED_ERROR = "group_invalid";

function guardKey(tenantId: string, containerRef: string): string {
  return JSON.stringify([tenantId, containerRef]);
}

export class DeliverPushEvents {
  // Mutual-exclusion guard, keyed per (tenantId, containerRef) — NOT one
  // global key (code-review finding — connectors/health WP7, revised): a
  // single global guard made `execute()` single-flight regardless of
  // caller, but `RedeliverParkedEvents`'s fire-and-forget hand-off calls
  // this same class after unparking exactly ONE container — under a global
  // guard, that single-container action would hold the ONE lock for the
  // duration of a full tenant-wide sweep (`execute()`'s own loop over
  // EVERY pending container across EVERY tenant), delaying the regular
  // scheduler's tick — and every other tenant's delivery — behind one
  // admin's scoped remediation click. A per-container guard instead lets
  // `drainContainer` (below) touch only its own (tenantId, containerRef),
  // never blocking any other container, while still closing the ORIGINAL
  // race this guard exists for: `claimDue`'s claim lease is fixed and never
  // renewed mid-drain (push-inbox-store.ts: "a crash-recovery lease, not a
  // normal-path value"), so a redeliver-triggered drain of container X large/
  // slow enough to run past that lease could otherwise let a concurrent
  // scheduler tick re-claim and redeliver rows of that SAME container X
  // still being processed — the double-delivery this guard prevents by
  // making any two drains of the SAME (tenantId, containerRef) mutually
  // exclusive, regardless of which caller triggered either one.
  private readonly guard = new SingleFlightGuard();

  private readonly sourcedByContainer: ReadonlyMap<string, SourcedPushSource>;
  private readonly sourcedBySource: ReadonlyMap<string, SourcedPushSource>;

  constructor(private readonly deps: DeliverPushEventsDeps) {
    const sourced = deps.sourcedSources ?? [];
    this.sourcedByContainer = new Map(sourced.map((s) => [s.containerRef, s]));
    this.sourcedBySource = new Map(sourced.map((s) => [s.source, s]));
  }

  async execute(): Promise<void> {
    const now = this.deps.clock.now();
    const pendingRefs = await this.deps.pushInboxStore.listPendingContainerRefs();

    for (const ref of pendingRefs) {
      try {
        await this.drainGuarded(ref.tenantId, ref.containerRef, now);
      } catch {
        // Isolation: one container's failure must not abort the tick —
        // the exact same guarantee RunDueSyncs's per-container loop
        // already provides for the poll path (spec-connectors.md kernel
        // responsibility #5).
      }
    }

    try {
      await this.deps.purgeParked?.execute();
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("connectors/runtime: parked push event purge threw", error);
    }
  }

  /**
   * Drains exactly ONE `(tenantId, containerRef)`'s due rows — the scoped
   * entry point `RedeliverParkedEvents` calls after unparking a single
   * container (code-review finding — connectors/health WP7), instead of
   * the tenant-wide `execute()` tick above. Goes through the SAME per-
   * container guard `execute()`'s own loop uses, so a redeliver-triggered
   * drain and the regular scheduler's drain of the SAME container can
   * never run concurrently, while every OTHER tenant/container is
   * completely unaffected — never blocked behind one container's drain.
   */
  async drainContainer(tenantId: string, containerRef: string): Promise<void> {
    const now = this.deps.clock.now();
    await this.drainGuarded(tenantId, containerRef, now);
  }

  private async drainGuarded(tenantId: string, containerRef: string, now: Date): Promise<void> {
    const key = guardKey(tenantId, containerRef);
    if (!this.guard.tryClaim(key, now)) {
      // eslint-disable-next-line no-console
      console.info("connectors/runtime: container drain already in flight, skipping", { tenantId, containerRef });
      return;
    }
    try {
      await this.drainOneContainer({ tenantId, containerRef }, now);
    } finally {
      this.guard.release(key);
    }
  }

  private async drainOneContainer(ref: PendingContainerRef, now: Date): Promise<void> {
    // Only registered sourced containers are capped; webhook calls keep the
    // original 3-argument, uncapped claim (ordering/backoff/parking unchanged).
    const sourcedContainer = this.sourcedByContainer.get(ref.containerRef);
    const dueRows = sourcedContainer
      ? await this.deps.pushInboxStore.claimDue(ref.tenantId, ref.containerRef, now, {
          limit: sourcedContainer.drainCap ?? DEFAULT_SOURCED_DRAIN_CAP,
        })
      : await this.deps.pushInboxStore.claimDue(ref.tenantId, ref.containerRef, now);
    if (sourcedContainer && dueRows.length >= (sourcedContainer.drainCap ?? DEFAULT_SOURCED_DRAIN_CAP)) {
      this.deps.onTickCapped?.(ref.tenantId, ref.containerRef);
    }
    if (dueRows.length === 0) return; // still backing off, or fully parked — nothing due this tick

    // claimDue orders by receivedAt ASCENDING (oldest first) — dueRows[0] is
    // therefore the oldest not-yet-delivered row, exactly what
    // connectors_webhook_inbox_drain_lag_seconds measures.
    const oldestReceivedAtMs = new Date(dueRows[0]!.receivedAt).getTime();
    const ageSeconds = Math.max(0, (now.getTime() - oldestReceivedAtMs) / 1000);
    this.deps.onInboxDrainTick(ageSeconds, ref.tenantId, ref.containerRef);

    // Re-resolved ONCE per container per tick, not once per row — see this
    // file's module doc and DeliverPushEventsDeps.resolveContextDefaults's
    // own doc comment.
    const contextDefaults = await this.deps.resolveContextDefaults(ref.containerRef);

    // Sequential, never concurrent, for this (tenant, containerRef) — the
    // literal implementation of "serialized per (tenant, container_ref)".
    // Last-writer-wins per source document: only the newest claimed row of
    // each document is delivered; `deleteOlderForSource` (in deliverOne) then
    // drops every older row of it, in this batch or backed-off/parked.
    const newestIdPerDoc = new Map<string, string>();
    for (const row of dueRows) newestIdPerDoc.set(pushRowSourceId(row), row.id);

    for (const row of dueRows) {
      if (newestIdPerDoc.get(pushRowSourceId(row)) !== row.id) continue;
      await this.deliverOne(row, contextDefaults, now);
    }
  }

  // #lizard forgives
  private async deliverOne(row: PushInboxRow, contextDefaults: ContextDefaults, now: Date): Promise<void> {
    const sourced = this.sourcedBySource.get(row.source);
    let defaults = contextDefaults;
    if (sourced && row.event.type === "upsert") {
      // Delivery-time re-check: a row whose scopes were never validated (or
      // are NULL) is parked, never indexed with the container defaults.
      if (row.scopes === null || !sourced.scopesAllowed(row.scopes)) {
        await this.parkRejected(row, "scopes_rejected", SCOPES_REJECTED_ERROR);
        return;
      }
      if (sourced.visibilityAllowed && (row.visibility === null || !sourced.visibilityAllowed(row.visibility, row.ownerSubject, row.event.document.sourceId, row.sharedBy, row.groupId))) {
        await this.parkRejected(row, "visibility_missing", VISIBILITY_REJECTED_ERROR);
        return;
      }
      if (row.visibility === "group" && !(await this.groupStillValid(sourced, row))) {
        await this.parkRejected(row, "group_invalid", GROUP_REJECTED_ERROR);
        return;
      }
      defaults = { ...contextDefaults, scopes: [...row.scopes] };
    }
    const bound = <T>(work: Promise<T>): Promise<T> =>
      sourced
        ? withTimeout(work, sourced.rowTimeoutMs ?? DEFAULT_SOURCED_ROW_TIMEOUT_MS, `push delivery (${row.source})`)
        : work;

    try {
      // Before applying, supersede (delete unapplied) every older event of this
      // document so a retried/parked older row can never land after this one.
      const superseded = await this.deps.pushInboxStore.deleteOlderForSource(row);
      if (superseded > 0) {
        console.info("connectors/runtime: superseded older push events", {
          tenantId: row.tenantId,
          containerRef: row.containerRef,
          superseded,
        });
      }
      if (row.event.type === "upsert") {
        const doc = row.event.document;
        await bound(
          this.deps.documentIngest.indexDocument({
            tenantId: row.tenantId,
            source: row.source,
            sourceID: qualifySourceId(row.containerRef, doc.sourceId),
            sourceUrl: doc.sourceUrl,
            title: doc.title,
            content: doc.content,
            format: doc.format,
            assertedAt: doc.assertedAt,
            metadata: doc.metadata,
            contextDefaults: defaults,
            containerKey: row.containerRef,
            ...(row.expiresAt !== null ? { expiresAt: row.expiresAt } : {}),
            ...(row.visibility !== null ? { visibility: row.visibility, ownerSubject: row.ownerSubject, ...(row.groupId !== null ? { groupId: row.groupId } : {}), sharedBy: row.sharedBy, sharedAt: row.sharedAt } : {}),
          }),
        );
      } else {
        await bound(
          this.deps.documentIngest.deleteDocument(
            row.tenantId,
            row.source,
            qualifySourceId(row.containerRef, row.event.sourceId),
          ),
        );
      }
      await this.deps.pushInboxStore.delete(row.tenantId, row.id);
    } catch (error) {
      if (error instanceof TimeoutError) this.deps.onDeliveryTimeout?.(row.source);
      await this.handleDeliveryFailure(row, error, now);
      return;
    }

    this.deps.onDeliveryOutcome?.(row.source, "delivered");
    const lagSeconds = Math.max(0, (now.getTime() - new Date(row.receivedAt).getTime()) / 1000);
    if (row.event.type === "upsert") this.deps.onDeliverLag?.(lagSeconds, row.source, row.visibility ?? "org");
    else this.deps.onDeleteDelivered?.(lagSeconds, row.source, row.visibility ?? "org");

    // Deliberately its OWN try/catch, not folded into the one above (code-
    // review finding — connectors/health WP7): the delete already
    // committed by this point, so a rejection here must never be routed
    // into handleDeliveryFailure — that would reschedule an already-deleted
    // row (reschedule() is a bare UPDATE with no rowcount check, so it
    // silently no-ops) and fire onDeliveryError for a row that in fact
    // delivered successfully. onDeliverySucceeded's contract is "never
    // reject" (composition root callers catch internally — see this
    // callback's own doc comment); if a caller ever violates it, log the
    // violation and move on rather than mis-attributing a successful
    // delivery as a failure. Awaited — see DeliverPushEventsDeps
    // .onDeliverySucceeded's doc comment: this is what makes "row gone" and
    // "bookkeeping committed" one atomic-from-the-caller's-perspective step
    // on the success path.
    try {
      await this.deps.onDeliverySucceeded?.(row.tenantId, row.containerRef, now.toISOString());
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("connectors/runtime: onDeliverySucceeded violated its never-reject contract after a successful delivery", {
        tenantId: row.tenantId,
        containerRef: row.containerRef,
        error,
      });
    }
  }

  /** D5: a group row is delivered only while the group exists and its owner is still a member; any failure of the check is a park. */
  private async groupStillValid(sourced: SourcedPushSource, row: PushInboxRow): Promise<boolean> {
    if (sourced.groupAllowed === undefined || row.ownerSubject === null || row.groupId === null) return false;
    try {
      return await sourced.groupAllowed(row.tenantId, row.ownerSubject, row.groupId);
    } catch {
      return false;
    }
  }

  /** Parks a sourced row that failed a delivery-time check; never retried, never defaulted. */
  private async parkRejected(row: PushInboxRow, reason: ParkReason, lastError: string): Promise<void> {
    // eslint-disable-next-line no-console
    console.warn(`connectors/runtime: sourced push row failed the delivery-time ${reason} check, parking`, {
      tenantId: row.tenantId,
      containerRef: row.containerRef,
      source: row.source,
      rowId: row.id,
    });
    await this.deps.pushInboxStore.reschedule({
      tenantId: row.tenantId,
      id: row.id,
      attempts: row.attempts + 1,
      nextAttemptAt: PARKED_NEXT_ATTEMPT_AT,
      lastError,
    });
    this.deps.onRowParked(row.tenantId, row.containerRef, reason);
    this.deps.onDeliveryOutcome?.(row.source, "parked");
  }

  private async handleDeliveryFailure(row: PushInboxRow, error: unknown, now: Date): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);

    // Deliberately its OWN try/catch (code-review finding — connectors/
    // health WP7, symmetric with deliverOne's own onDeliverySucceeded fix
    // above): onDeliveryError's contract is "never reject" (composition
    // root callers catch internally — same contract as onDeliverySucceeded).
    // If a caller ever violates it, a rejection here must not abort the
    // reschedule/quarantine bookkeeping below — that bookkeeping is real
    // production state (the row's own attempts/backoff), not something a
    // broken observability callback should be able to skip.
    try {
      await this.deps.onDeliveryError?.(row.tenantId, row.containerRef, message, now.toISOString());
    } catch (callbackError) {
      // eslint-disable-next-line no-console
      console.error("connectors/runtime: onDeliveryError violated its never-reject contract", {
        tenantId: row.tenantId,
        containerRef: row.containerRef,
        error: callbackError,
      });
    }

    // See this file's module doc ("one counter, not three") for why
    // row.attempts feeds all three "before" counters.
    const outcome = decideOutcomeForError("transient", {
      consecutiveFailuresBefore: row.attempts,
      consecutiveReschedulesBefore: row.attempts,
      consecutiveErrorRunsBefore: row.attempts,
    });

    if (outcome.action === "quarantine") {
      await this.deps.pushInboxStore.reschedule({
        tenantId: row.tenantId,
        id: row.id,
        attempts: outcome.consecutiveFailures,
        nextAttemptAt: PARKED_NEXT_ATTEMPT_AT,
        lastError: message,
      });
      this.deps.onRowParked(row.tenantId, row.containerRef, "failures_ceiling");
      this.deps.onDeliveryOutcome?.(row.source, "parked");
      return;
    }

    // 'transient' kind never produces a 'reschedule' action (only
    // 'auth'/'permanent'/'rate_limited' do — retry-policy.ts's
    // decideOutcomeForError), so `action` here is always 'retry'; typed as
    // the general RetryAction anyway to keep this call site honest about
    // computeNextAttemptDelayMs's real signature rather than narrowing it
    // with an unchecked cast.
    const action: RetryAction = outcome.action;
    const delayMs = computeNextAttemptDelayMs(action, outcome.consecutiveReschedules, undefined, () =>
      this.deps.randomSource.next(),
    );
    // delayMs is only ever null for a 'quarantine' outcome, already handled
    // above — the ?? 0 fallback is defensive, never actually exercised.
    const nextAttemptAt = new Date(now.getTime() + (delayMs ?? 0)).toISOString();

    await this.deps.pushInboxStore.reschedule({
      tenantId: row.tenantId,
      id: row.id,
      attempts: outcome.consecutiveFailures,
      nextAttemptAt,
      lastError: message,
    });
    this.deps.onDeliveryOutcome?.(row.source, "retried");
  }
}
