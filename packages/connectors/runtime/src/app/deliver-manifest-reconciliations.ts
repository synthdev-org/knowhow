// DeliverManifestReconciliations — the manifest-reconciliation drain-loop
// tick (docs/plans/plan-webhook-completion.md Phase 3;
// spec-webhook-connector.md decision log #5). Its only future caller is
// `adapters/scheduler/`'s `IntervalScheduler`, wired at Phase 4's
// composition root — this is why `execute()` below takes NO arguments,
// mirroring `DeliverPushEvents.execute(): Promise<void>` exactly, and
// swallows one container's/tenant's failure rather than letting it abort the
// whole tick (the same per-container isolation guarantee
// `DeliverPushEvents.execute()`/`RunDueSyncs.runDuePerContainerFetches`
// already provide).
//
// Unlike `DeliverPushEvents` (one row == one document, one delivery
// attempt), this use case's unit of work is one CONTAINER's whole declared
// live set — one claimed row can drive up to the manifest item cap's worth
// of sequential `deleteDocument` calls (5,000, Phase 4's own config; not
// this phase's concern). `documentIngest.listDocumentRefs` is fetched
// exactly ONCE per tenant per tick (not once per container) and reused for
// every container in that tenant's group — see `execute()`'s own grouping
// step.
//
// JUDGMENT CALL — eligibility recheck at claim time, not enqueue time
// (plan's own "Assumptions" section, restated here for this file's
// reasoning): `connectors/runtime` cannot read `webhook_container` directly
// (rule 11; no `connectors-runtime -> connectors-webhook` edge exists).
// `isReconciliationEligible` is a plain injected callback — the SAME
// composition-root callback-bridge pattern `DeliverPushEvents`'s own
// `resolveContextDefaults`/`onDeliverySucceeded`/`onDeliveryError` already
// establish for reaching connectors/webhook-owned data (architecture rule
// 7). `false` is a legitimate CANCELLATION (`discard`), not a failure — it
// never touches retry-policy.ts.
//
// JUDGMENT CALL — `onReconciliationCompleted` fires only on a TERMINAL
// outcome for this row (`done` or `quarantined`), never on a plain
// `reschedule` — its name and its stated purpose (writing
// `last_reconciliation_at`/`last_reconciliation_deleted_count`/
// `last_reconciliation_error` onto `webhook_container`, Phase 4) both read
// as "the reconciliation's current/final state," not "every transient retry
// blip." This mirrors `DeliverPushEvents`'s own split between
// `onDeliverySucceeded`/`onDeliveryError` (fired on every attempt) only in
// spirit, not literally — this phase's frozen shape is ONE combined
// callback taking `{ deletedCount, error }`, not two, so "terminal only" is
// this file's own judgment call about when to invoke it, not a literal
// mirror of that other file's per-attempt firing.
//
// JUDGMENT CALL — failure classification, identical reasoning to
// `DeliverPushEvents`'s own "one counter, not three" / "always 'transient'"
// module-doc judgment calls: every `deleteDocument` failure at reconciliation
// time is classified as retry-policy.ts's `'transient'` `ConnectorErrorKind`
// (this use case has no connector to report `'auth'`/`'permanent'`/
// `'rate_limited'` distinctions — the only possible failure is `indexing/app`
// itself rejecting the delete), and `row.attempts` feeds all three of
// `decideOutcomeForError`'s "before" counters (this row has no multi-page-run
// concept either — see `deliver-push-events.ts`'s own doc comment for why
// that makes `consecutiveReschedules`/`consecutiveErrorRuns` safe to derive
// from the same single counter).

import type { DocumentIngest } from "@knowhow/indexing";

import {
  type ManifestReconciliationRow,
  type ManifestReconciliationStore,
} from "../domain/manifest-reconciliation-store.js";
import type { PendingContainerRef } from "../domain/push-inbox-store.js";
import { isQualifiedFor, qualifySourceId } from "../domain/instance-identity.js";
import { computeNextAttemptDelayMs, decideOutcomeForError, type RetryAction } from "../domain/retry-policy.js";
import { diffSweepDeletes } from "../domain/sweep-diff.js";
import type { RandomSource, RuntimeClock } from "./types.js";

/** Every `connector_manifest_reconciliation` row this phase's only caller
 *  (`connectors/webhook`) produces is stamped with this literal source, and
 *  it is the same literal `deleteDocument`/`listDocumentRefs` are called
 *  with here — mirrors `IngestPushEvent`'s own `WEBHOOK_PUSH_SOURCE`
 *  constant/reasoning; kept as its own local constant (not imported from
 *  that file) since the two are independent freezes that happen to share a
 *  literal value today, not a coupled one. */
const WEBHOOK_MANIFEST_SOURCE = "webhook";

/** The three outcome labels `connectors_webhook_manifest_reconciliation_total`
 *  is keyed on (Phase 3's own metrics spec) — all three are actually
 *  invoked by this class, not just declared here as a type. */
export type ReconciliationOutcome = "done" | "quarantined" | "discarded";

export interface DeliverManifestReconciliationsDeps {
  readonly manifestReconciliationStore: ManifestReconciliationStore;
  /** Only the two methods this use case calls (rule 10/14's "narrow,
   *  purpose-built" typing convention — mirrors
   *  `WholeSourceSweepDeps.documentIngest`'s own `Pick<>` typing: this use
   *  case, like the whole-source sweep, needs both a read (to compute the
   *  indexed-set side of the diff) and a write, never `indexDocument`/
   *  `reindexDocument`). */
  readonly documentIngest: Pick<DocumentIngest, "listDocumentRefs" | "deleteDocument">;
  /** Composition-root closure checking BOTH container state (active,
   *  `fullSyncEnabled` still true) AND token validity — see this file's
   *  module doc for why this is a plain callback, not a direct cross-module
   *  call. `false` -> the claimed row is discarded (cancelled), never
   *  retried/quarantined. Takes `tenantId` (already known to the caller —
   *  `processContainer` has it from `listPendingContainerRefs`'s grouping)
   *  so the composition-root implementation never has to re-derive the
   *  owning tenant via a second unscoped lookup keyed on `containerRef`
   *  alone, which is not guaranteed globally unique across tenants
   *  (`webhook_container`'s primary key is `(tenant_id, id)`, not `id`). */
  readonly isReconciliationEligible: (tenantId: string, containerRef: string) => Promise<boolean>;
  /** Health-surface bridge (Phase 4 writes `last_reconciliation_at`/
   *  `last_reconciliation_deleted_count`/`last_reconciliation_error` onto
   *  `webhook_container` from this). Called on a TERMINAL outcome only
   *  (`done` or `quarantined`) — see this file's module doc's own "JUDGMENT
   *  CALL" for why. `error: null` on success. May return `Promise<void>` or
   *  `void`; this class NEVER lets its rejection abort real bookkeeping
   *  already committed (delete/quarantine), mirroring `DeliverPushEvents`'s
   *  own never-reject-contract discipline for its analogous callbacks —
   *  a violation is caught and logged, not propagated. */
  readonly onReconciliationCompleted: (
    tenantId: string,
    containerRef: string,
    result: { deletedCount: number; error: string | null },
  ) => Promise<void> | void;
  readonly clock: RuntimeClock;
  /** Injected jitter source for `computeNextAttemptDelayMs` (rule-testing
   *  rule 6), the exact same contract `DeliverPushEventsDeps.randomSource`
   *  already establishes. */
  readonly randomSource: RandomSource;
  /** Feeds `connectors_webhook_manifest_reconciliation_total{outcome}` —
   *  called exactly once per row per terminal/cancelled outcome (never for
   *  a plain reschedule, which is not yet terminal). */
  readonly onOutcome: (outcome: ReconciliationOutcome, tenantId: string, containerRef: string) => void;
  /** Feeds `connectors_webhook_manifest_reconciliation_lag_seconds{tenant_id,
   *  container_ref}` — called once per container visited this tick with a
   *  claimable row, given the age (in seconds) of that row's `receivedAt`,
   *  mirroring `DeliverPushEventsDeps.onInboxDrainTick`'s exact shape/
   *  computation. */
  readonly onReconciliationLagTick: (ageSeconds: number, tenantId: string, containerRef: string) => void;
  /** Feeds `connectors_webhook_manifest_deletes_total` (a single unlabeled
   *  global counter — Phase 3's own metrics spec) — called once per
   *  successful `deleteDocument` call, not once per row. */
  readonly onDeleteIssued: (tenantId: string, containerRef: string) => void;
}

export class DeliverManifestReconciliations {
  constructor(private readonly deps: DeliverManifestReconciliationsDeps) {}

  async execute(): Promise<void> {
    const now = this.deps.clock.now();
    const pendingRefs = await this.deps.manifestReconciliationStore.listPendingContainerRefs();

    // In-memory grouping by tenantId (no new query) — step 2 of this file's
    // module doc / plan-webhook-completion.md Phase 3's own spec.
    const byTenant = new Map<string, PendingContainerRef[]>();
    for (const ref of pendingRefs) {
      const existing = byTenant.get(ref.tenantId);
      if (existing) {
        existing.push(ref);
      } else {
        byTenant.set(ref.tenantId, [ref]);
      }
    }

    for (const [tenantId, refs] of byTenant) {
      let indexedSourceIds: string[];
      try {
        // Exactly ONCE per tenant per tick — reused for every container in
        // this tenant's group below, never re-fetched per container.
        const indexedRefs = await this.deps.documentIngest.listDocumentRefs(tenantId, WEBHOOK_MANIFEST_SOURCE);
        indexedSourceIds = indexedRefs.map((ref) => ref.sourceID);
      } catch {
        // Isolation: one tenant's listDocumentRefs failure must not abort
        // another tenant's processing this tick — the same guarantee
        // DeliverPushEvents.execute()'s per-container try/catch provides,
        // applied here at the tenant-fetch granularity since that is the
        // unit that can fail before any row-level work even starts.
        continue;
      }

      for (const ref of refs) {
        try {
          await this.processContainer(ref.tenantId, ref.containerRef, indexedSourceIds, now);
        } catch {
          // Isolation: one container's failure must not abort the tick.
        }
      }
    }
  }

  private async processContainer(
    tenantId: string,
    containerRef: string,
    indexedSourceIds: readonly string[],
    now: Date,
  ): Promise<void> {
    const claimedRows = await this.deps.manifestReconciliationStore.claimDue(tenantId, containerRef, now);
    // enqueue is an upsert (manifest-reconciliation-store.ts's own doc
    // comment) -> at most one row per (tenant, containerRef) pair, ever.
    const row = claimedRows[0];
    if (!row) return; // still backing off, or nothing pending this tick

    const ageSeconds = Math.max(0, (now.getTime() - new Date(row.receivedAt).getTime()) / 1000);
    this.deps.onReconciliationLagTick(ageSeconds, tenantId, containerRef);

    const eligible = await this.deps.isReconciliationEligible(tenantId, containerRef);
    if (!eligible) {
      await this.deps.manifestReconciliationStore.discard(tenantId, row.id, row.receivedAt);
      // eslint-disable-next-line no-console
      console.info("connectors/runtime: reconciliation cancelled — container ineligible", { tenantId, containerRef });
      this.deps.onOutcome("discarded", tenantId, containerRef);
      return;
    }

    // Qualify the manifest's bare live ids, and filter the tenant's whole
    // indexed set down to exactly this container's own prefix (rule: a
    // container can never delete another container's/source's documents —
    // spec-webhook-connector.md's own "Manifest deletion scope" security
    // note) — both built as plain arrays before diffSweepDeletes (its real
    // signature takes arrays, not Sets).
    const liveQualified = row.liveSourceIds.map((sourceId) => qualifySourceId(containerRef, sourceId));
    const indexedQualified = indexedSourceIds.filter((sourceId) => isQualifiedFor(sourceId, containerRef));
    const toDelete = diffSweepDeletes(liveQualified, indexedQualified);

    // Seeded from the row's own persisted running total (deliberately NOT 0)
    // — a retried row that had already deleted some documents on a prior
    // attempt before failing simply re-diffs and re-deletes what's left on
    // the next attempt (deleteDocument's idempotence makes this safe;
    // deliberately no PER-ID "already deleted" tracking persisted anywhere,
    // per the plan's own explicit instruction), but the CUMULATIVE COUNT
    // itself must still carry forward, or a multi-attempt reconciliation
    // under-reports how many documents it actually deleted overall.
    let deletedCount = row.deletedCount;

    // Sequential, one id at a time — plan-webhook-completion.md Phase 3's
    // decided design ("Known limitations": up to 5,000 sequential deletes
    // can occupy a tick, an accepted, bounded tradeoff, not a gap to
    // silently optimize away). deleteDocument is documented idempotent and
    // order-independent (see the "already deleted" reasoning above), so
    // sequential processing is a latency choice, not a correctness
    // requirement — but concurrent batching was never decided or tested at
    // its batch boundary, so this stays sequential rather than reintroducing
    // that undecided complexity.
    for (const sourceID of toDelete) {
      // eslint-disable-next-line no-await-in-loop -- sequential by design, see comment above.
      const outcome = await this.deps.documentIngest.deleteDocument(tenantId, WEBHOOK_MANIFEST_SOURCE, sourceID).then(
        () => ({ ok: true as const }),
        (reason: unknown) => ({ ok: false as const, reason }),
      );

      if (!outcome.ok) {
        await this.handleDeliveryFailure(row, outcome.reason, now, deletedCount);
        return;
      }

      deletedCount += 1;
      this.deps.onDeleteIssued(tenantId, containerRef);
      // eslint-disable-next-line no-console
      console.info("connectors/runtime: manifest reconciliation deleted a document", { tenantId, containerRef, sourceID });
    }

    await this.deps.manifestReconciliationStore.delete(tenantId, row.id, row.receivedAt);
    this.deps.onOutcome("done", tenantId, containerRef);
    await this.callOnReconciliationCompleted(tenantId, containerRef, { deletedCount, error: null });
  }

  private async handleDeliveryFailure(
    row: ManifestReconciliationRow,
    error: unknown,
    now: Date,
    deletedCount: number,
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);

    // Same "always 'transient'" / "one counter, not three" judgment calls as
    // DeliverPushEvents.handleDeliveryFailure — see this file's own module
    // doc for the full reasoning.
    const outcome = decideOutcomeForError("transient", {
      consecutiveFailuresBefore: row.attempts,
      consecutiveReschedulesBefore: row.attempts,
      consecutiveErrorRunsBefore: row.attempts,
    });

    if (outcome.action === "quarantine") {
      await this.deps.manifestReconciliationStore.quarantine(row.tenantId, row.id, message, row.receivedAt);
      // eslint-disable-next-line no-console
      console.error("connectors/runtime: manifest reconciliation quarantined after repeated failures", {
        tenantId: row.tenantId,
        containerRef: row.containerRef,
        error: message,
      });
      this.deps.onOutcome("quarantined", row.tenantId, row.containerRef);
      await this.callOnReconciliationCompleted(row.tenantId, row.containerRef, { deletedCount, error: message });
      return;
    }

    // 'transient' kind never produces a 'reschedule' action (retry-policy.ts:
    // only 'auth'/'permanent'/'rate_limited' do), so `action` here is always
    // 'retry' — typed as the general RetryAction anyway to keep this call
    // site honest about computeNextAttemptDelayMs's real signature rather
    // than narrowing it with an unchecked cast (mirrors
    // deliver-push-events.ts's own identical comment/pattern).
    const action: RetryAction = outcome.action;
    const delayMs = computeNextAttemptDelayMs(action, outcome.consecutiveReschedules, undefined, () =>
      this.deps.randomSource.next(),
    );
    const nextAttemptAt = new Date(now.getTime() + (delayMs ?? 0)).toISOString();

    await this.deps.manifestReconciliationStore.reschedule({
      tenantId: row.tenantId,
      id: row.id,
      attempts: outcome.consecutiveFailures,
      nextAttemptAt,
      lastError: message,
      deletedCount,
      receivedAt: row.receivedAt,
    });
  }

  private async callOnReconciliationCompleted(
    tenantId: string,
    containerRef: string,
    result: { deletedCount: number; error: string | null },
  ): Promise<void> {
    try {
      await this.deps.onReconciliationCompleted(tenantId, containerRef, result);
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("connectors/runtime: onReconciliationCompleted violated its never-reject contract", {
        tenantId,
        containerRef,
        error,
      });
    }
  }
}
