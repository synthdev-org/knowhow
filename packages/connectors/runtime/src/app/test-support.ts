// Shared test fakes for the app/ use-case suite (rule-testing rule 4 —
// "fakes/mocks only at ports"). NOT a *.test.ts file itself (no `describe`/
// `it` here) so vitest's `packages/**/*.test.ts` glob never picks it up as
// its own suite; it exists purely to keep every use-case test file's fake
// construction identical and DRY.

import { decodeCompositeCursor, encodeCompositeCursor } from "@knowhow/cursor-codec";
import type { DocumentIngest, DocumentRef, IndexDocumentInput, IndexDocumentResult } from "@knowhow/indexing";
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";

import type {
  DocumentStatusRow,
  DocumentStatusStore,
  ListDocumentStatusOpts,
  RecordDocumentStatusAttemptInput,
} from "../domain/document-status.js";

import {
  CLAIM_LEASE_MS,
  PARKED_NEXT_ATTEMPT_AT,
  pushRowSourceId,
  type PendingContainerRef,
  type ClaimDueOptions,
  type PushInboxEnqueueInput,
  type PushInboxRescheduleInput,
  type PushInboxRow,
  type PushInboxStore,
} from "../domain/push-inbox-store.js";
import {
  MANIFEST_RECONCILIATION_CLAIM_LEASE_MS,
  MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT,
  type ManifestReconciliationEnqueueInput,
  type ManifestReconciliationRescheduleInput,
  type ManifestReconciliationRow,
  type ManifestReconciliationStore,
} from "../domain/manifest-reconciliation-store.js";
import type { SyncState, SyncStateStore, SyncStateWrite } from "../domain/sync-state.js";
import type { RandomSource, RuntimeClock } from "./types.js";

const DEFAULT_TENANT_RESOLUTION: TenantResolution = { ok: true, dbTarget: null };

export function fakeTenantResolver(resolution: TenantResolution = DEFAULT_TENANT_RESOLUTION): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

export function fixedClock(iso: string): RuntimeClock {
  return { now: () => new Date(iso) };
}

/** A `RandomSource` that always returns `value` — the jitter equivalent of
 *  `fixedClock` (rule-testing rule 6, applied to randomness: no
 *  `Math.random()` anywhere in a test). Defaults to `0.5`, which
 *  `computeNextAttemptDelayMs`'s jitter formula maps to "no jitter" (the
 *  unmodified base delay) — the least surprising default for tests that
 *  don't care about jitter specifically. */
export function fixedRandomSource(value = 0.5): RandomSource {
  return { next: () => value };
}

/** An in-memory `SyncStateStore` keyed on `(tenantId, connectorInstance,
 *  containerKey)`, seeded from `initial`. `upsert` can be scripted to throw
 *  on a given call index — the "cursor persisted after delivery" ordering
 *  test needs a store whose write fails AFTER delivery has already
 *  happened, to prove delivery isn't rolled back by it. */
export function fakeSyncStateStore(
  initial: SyncState[] = [],
  options?: { throwOnUpsertCall?: number },
) {
  const rows = new Map<string, SyncState>();
  for (const row of initial) {
    rows.set(rowKey(row.tenantId, row.connectorInstance, row.containerKey), row);
  }
  const upsertCalls: SyncStateWrite[] = [];
  let upsertCallCount = 0;

  const store: SyncStateStore = {
    get: vi.fn(async (tenantId, connectorInstance, containerKey) => {
      return rows.get(rowKey(tenantId, connectorInstance, containerKey)) ?? null;
    }),
    upsert: vi.fn(async (write: SyncStateWrite) => {
      upsertCallCount += 1;
      upsertCalls.push(write);
      if (options?.throwOnUpsertCall === upsertCallCount) {
        throw new Error(`fakeSyncStateStore: scripted upsert failure on call #${upsertCallCount}`);
      }
      rows.set(rowKey(write.tenantId, write.connectorInstance, write.containerKey), {
        ...write,
        updatedAt: new Date().toISOString(),
      });
    }),
    listByInstance: vi.fn(async (tenantId, connectorInstance) => {
      return [...rows.values()].filter(
        (row) => row.tenantId === tenantId && row.connectorInstance === connectorInstance,
      );
    }),
    listByTenant: vi.fn(async (tenantId) => {
      return [...rows.values()].filter((row) => row.tenantId === tenantId);
    }),
    delete: vi.fn(async (tenantId, connectorInstance, containerKey) => {
      rows.delete(rowKey(tenantId, connectorInstance, containerKey));
    }),
  };

  return { store, rows, upsertCalls };
}

function rowKey(tenantId: string, connectorInstance: string, containerKey: string): string {
  return `${tenantId}|${connectorInstance}|${containerKey}`;
}

export function makeSyncState(overrides: Partial<SyncState> & Pick<SyncState, "tenantId" | "connectorInstance" | "containerKey">): SyncState {
  return {
    cursor: null,
    lastIncrementalAt: null,
    lastSweepAt: null,
    lastError: null,
    consecutiveFailures: 0,
    consecutiveReschedules: 0,
    consecutiveErrorRuns: 0,
    quarantined: false,
    nextAttemptAt: null,
    lastRunDocumentsDelivered: 0,
    lastRunDocumentsFailed: 0,
    lastErrorOrigin: null,
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

/** A faked `DocumentIngest` recording every call — including
 *  `reindexDocument`, so a test can assert it is NEVER invoked (guarding
 *  against future drift onto ops-only tooling). */
export function fakeDocumentIngest(options?: {
  indexDocumentImpl?: (input: IndexDocumentInput) => Promise<IndexDocumentResult>;
  listDocumentRefsResult?: DocumentRef[];
}): DocumentIngest & {
  indexDocumentCalls: IndexDocumentInput[];
  deleteDocumentCalls: Array<{ tenantID: string; source: string; sourceID: string }>;
} {
  const indexDocumentCalls: IndexDocumentInput[] = [];
  const deleteDocumentCalls: Array<{ tenantID: string; source: string; sourceID: string }> = [];

  return {
    indexDocumentCalls,
    deleteDocumentCalls,
    indexDocument: vi.fn(async (input: IndexDocumentInput) => {
      indexDocumentCalls.push(input);
      if (options?.indexDocumentImpl) return options.indexDocumentImpl(input);
      return { documentId: input.sourceID, chunksIndexed: 1 };
    }),
    deleteDocument: vi.fn(async (tenantID: string, source: string, sourceID: string) => {
      deleteDocumentCalls.push({ tenantID, source, sourceID });
    }),
    listDocumentRefs: vi.fn(async () => options?.listDocumentRefsResult ?? []),
    reindexDocument: vi.fn(async () => {
      throw new Error("fakeDocumentIngest: reindexDocument must never be called by connectors/runtime");
    }),
  };
}

/** Builds a `PushInboxRow` with sensible defaults — the push-inbox
 *  equivalent of `makeSyncState` above. */
export function makePushInboxRow(
  overrides: Partial<PushInboxRow> & Pick<PushInboxRow, "tenantId" | "containerRef" | "event">,
): PushInboxRow {
  return {
    id: `row-${randomUUID()}`,
    source: "webhook",
    attempts: 0,
    nextAttemptAt: new Date(0).toISOString(),
    lastError: null,
    receivedAt: new Date(0).toISOString(),
    scopes: null,
    visibility: null,
    ownerSubject: null,
    groupId: null,
    sharedBy: null,
    sharedAt: null,
    expiresAt: null,
    ...overrides,
  };
}

/** An in-memory `PushInboxStore`, seeded from `initial` — mirrors
 *  `fakeSyncStateStore`'s shape/conventions. `claimDue` filters by
 *  `nextAttemptAt <= asOf`, sorts by `receivedAt` ascending, AND atomically
 *  advances each matched row's `nextAttemptAt` to `asOf + CLAIM_LEASE_MS`
 *  before returning — mirroring `PgPushInboxStore`'s real atomic-claim SQL
 *  (push-inbox-store.ts's `CLAIM_LEASE_MS` doc comment), so a test exercising
 *  two concurrent `claimDue` calls observes the same non-overlapping-claim
 *  guarantee the real adapter provides, not the old plain-SELECT behavior.
 *  `enqueueCalls`/`rescheduleCalls`/`deleteCalls` are exposed for tests that
 *  need to assert on the exact input a use case passed, not just the
 *  resulting row state. */
export function fakePushInboxStore(initial: PushInboxRow[] = []) {
  const rows = new Map<string, PushInboxRow>(initial.map((row) => [row.id, row]));
  const enqueueCalls: PushInboxEnqueueInput[] = [];
  const rescheduleCalls: PushInboxRescheduleInput[] = [];
  const deleteCalls: Array<{ tenantId: string; id: string }> = [];
  let nextGeneratedId = 0;

  const store: PushInboxStore = {
    enqueue: vi.fn(async (input: PushInboxEnqueueInput) => {
      enqueueCalls.push(input);
      nextGeneratedId += 1;
      const id = `generated-${nextGeneratedId}`;
      rows.set(id, pushInboxRowFromInput(input, id, nextGeneratedId));
    }),
    claimDue: vi.fn(async (tenantId: string, containerRef: string, asOf: Date, options?: ClaimDueOptions) => {
      const due = [...rows.values()]
        .filter(
          (row) =>
            row.tenantId === tenantId &&
            row.containerRef === containerRef &&
            new Date(row.nextAttemptAt).getTime() <= asOf.getTime(),
        )
        .sort((a, b) => new Date(a.receivedAt).getTime() - new Date(b.receivedAt).getTime());
      const claimed = options?.limit === undefined ? due : due.slice(0, options.limit);

      const leaseUntil = new Date(asOf.getTime() + CLAIM_LEASE_MS).toISOString();
      return claimed.map((row) => {
        const leased = { ...row, nextAttemptAt: leaseUntil };
        rows.set(row.id, leased);
        return leased;
      });
    }),
    reschedule: vi.fn(async (input: PushInboxRescheduleInput) => {
      rescheduleCalls.push(input);
      const existing = rows.get(input.id);
      if (!existing) return;
      rows.set(input.id, {
        ...existing,
        attempts: input.attempts,
        nextAttemptAt: input.nextAttemptAt,
        lastError: input.lastError,
      });
    }),
    delete: vi.fn(async (tenantId: string, id: string) => {
      deleteCalls.push({ tenantId, id });
      rows.delete(id);
    }),
    listPendingContainerRefs: vi.fn(async (): Promise<PendingContainerRef[]> => {
      const seen = new Map<string, PendingContainerRef>();
      for (const row of rows.values()) {
        seen.set(`${row.tenantId}|${row.containerRef}`, { tenantId: row.tenantId, containerRef: row.containerRef });
      }
      return [...seen.values()];
    }),
    countParked: vi.fn(async (tenantId: string, containerRef: string): Promise<number> => {
      return [...rows.values()].filter(
        (row) => row.tenantId === tenantId && row.containerRef === containerRef && row.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT,
      ).length;
    }),
    countParkedByTenant: vi.fn(async (tenantId: string): Promise<ReadonlyMap<string, number>> => {
      const counts = new Map<string, number>();
      for (const row of rows.values()) {
        if (row.tenantId === tenantId && row.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT) {
          counts.set(row.containerRef, (counts.get(row.containerRef) ?? 0) + 1);
        }
      }
      return counts;
    }),
    // docs/specs/spec-connector-health.md Decision 3 (plan-deliver-connector-
    // health.md WP6) — mirrors PgPushInboxStore.unparkContainer's real SQL:
    // resets attempts/nextAttemptAt for exactly the PARKED rows matching
    // this (tenantId, containerRef), returns the count reset. Uses the
    // caller-supplied `asOf` (rule-testing rule 6), never a real `new
    // Date()`, mirroring claimDue's own fake above.
    unparkContainer: vi.fn(async (tenantId: string, containerRef: string, asOf: Date): Promise<number> => {
      let resetCount = 0;
      for (const [id, row] of rows.entries()) {
        if (row.tenantId === tenantId && row.containerRef === containerRef && row.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT) {
          rows.set(id, { ...row, attempts: 0, nextAttemptAt: asOf.toISOString() });
          resetCount += 1;
        }
      }
      return resetCount;
    }),
    // Mirrors PgPushInboxStore.deleteOlderForSource: same tenant/container/
    // source/document id, strictly earlier in (receivedAt, insertion) order.
    deleteOlderForSource: vi.fn(async (newer: PushInboxRow): Promise<number> => {
      const order = [...rows.keys()];
      const key = (row: PushInboxRow) => [new Date(row.receivedAt).getTime(), order.indexOf(row.id)] as const;
      const [nt, ni] = key(newer);
      let removed = 0;
      for (const [id, row] of [...rows.entries()]) {
        const [t, i] = key(row);
        if (
          row.tenantId === newer.tenantId &&
          row.containerRef === newer.containerRef &&
          row.source === newer.source &&
          pushRowSourceId(row) === pushRowSourceId(newer) &&
          (t < nt || (t === nt && i < ni))
        ) {
          rows.delete(id);
          removed += 1;
        }
      }
      return removed;
    }),
    // Mirror the Pg adapter's SQL (event type 'upsert', same doc id).
    deleteUpsertsForPrefix: vi.fn(async (tenantId: string, containerRef: string, source: string, prefix: string, visibility?: string) => {
      let removed = 0;
      for (const [id, row] of [...rows.entries()]) {
        if (row.tenantId === tenantId && row.containerRef === containerRef && row.source === source && row.event.type === "upsert" && pushRowSourceId(row).startsWith(prefix) && (visibility === undefined || row.visibility === visibility)) {
          rows.delete(id);
          removed += 1;
        }
      }
      return removed;
    }),
    deleteUpsertsForDocument: vi.fn(async (tenantId: string, containerRef: string, source: string, sourceId: string) => {
      let removed = 0;
      for (const [id, row] of [...rows.entries()]) {
        if (
          row.tenantId === tenantId &&
          row.containerRef === containerRef &&
          row.source === source &&
          row.event.type === "upsert" &&
          pushRowSourceId(row) === sourceId
        ) {
          rows.delete(id);
          removed += 1;
        }
      }
      return removed;
    }),
    purgeParked: vi.fn(async (source: string, receivedBefore: Date) => {
      let removed = 0;
      for (const [id, row] of [...rows.entries()]) {
        if (
          row.source === source &&
          row.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT &&
          new Date(row.receivedAt).getTime() < receivedBefore.getTime()
        ) {
          rows.delete(id);
          removed += 1;
        }
      }
      return removed;
    }),
    summarizeBySource: vi.fn(async (tenantId: string, source: string, sourceIdPrefix?: string) => {
      const waiting = [...rows.values()].filter(
        (row) =>
          row.tenantId === tenantId &&
          row.source === source &&
          row.nextAttemptAt !== PARKED_NEXT_ATTEMPT_AT &&
          (sourceIdPrefix === undefined || pushRowSourceId(row)?.startsWith(sourceIdPrefix) === true),
      );
      const oldest = waiting.map((row) => row.receivedAt).sort()[0] ?? null;
      return { pending: waiting.length, oldestReceivedAt: oldest };
    }),
    findNewestForDocument: vi.fn(async (tenantId: string, containerRef: string, source: string, sourceId: string) => {
      const matches = [...rows.values()]
        .filter(
          (row) =>
            row.tenantId === tenantId &&
            row.containerRef === containerRef &&
            row.source === source &&
            pushRowSourceId(row) === sourceId,
        )
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
      const newest = matches[0];
      return newest ? { parked: newest.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT, lastError: newest.lastError } : null;
    }),
  };

  return { store, rows, enqueueCalls, rescheduleCalls, deleteCalls };
}

/** Builds a `ManifestReconciliationRow` with sensible defaults — the
 *  manifest-reconciliation equivalent of `makePushInboxRow` above. */
export function makeManifestReconciliationRow(
  overrides: Partial<ManifestReconciliationRow> & Pick<ManifestReconciliationRow, "tenantId" | "containerRef" | "liveSourceIds">,
): ManifestReconciliationRow {
  return {
    id: `row-${randomUUID()}`,
    source: "webhook",
    attempts: 0,
    nextAttemptAt: new Date(0).toISOString(),
    lastError: null,
    quarantined: false,
    receivedAt: new Date(0).toISOString(),
    deletedCount: 0,
    ...overrides,
  };
}

/** An in-memory `ManifestReconciliationStore`, seeded from `initial` —
 *  mirrors `fakePushInboxStore`'s shape/conventions exactly, including the
 *  atomic-claim-lease behavior (30 minutes here, not push-inbox's 5), and
 *  the one deliberate divergence: `enqueue` is an UPSERT keyed on
 *  `(tenantId, containerRef)` — a second enqueue for an existing pair
 *  replaces it in place (resetting attempts/nextAttemptAt/quarantined),
 *  rather than adding a second row. */
export function fakeManifestReconciliationStore(initial: ManifestReconciliationRow[] = []) {
  const rows = new Map<string, ManifestReconciliationRow>(initial.map((row) => [row.id, row]));
  const enqueueCalls: ManifestReconciliationEnqueueInput[] = [];
  const rescheduleCalls: ManifestReconciliationRescheduleInput[] = [];
  const deleteCalls: Array<{ tenantId: string; id: string }> = [];
  const discardCalls: Array<{ tenantId: string; id: string }> = [];
  const quarantineCalls: Array<{ tenantId: string; id: string; lastError: string | null }> = [];
  let nextGeneratedId = 0;

  function findByTenantAndContainer(tenantId: string, containerRef: string): ManifestReconciliationRow | undefined {
    return [...rows.values()].find((row) => row.tenantId === tenantId && row.containerRef === containerRef);
  }

  const store: ManifestReconciliationStore = {
    enqueue: vi.fn(async (input: ManifestReconciliationEnqueueInput) => {
      enqueueCalls.push(input);
      const existing = findByTenantAndContainer(input.tenantId, input.containerRef);
      if (existing) {
        // Upsert: replaces the existing row's mutable fields in place —
        // never adds a second row for the same (tenantId, containerRef).
        rows.set(existing.id, {
          ...existing,
          source: input.source,
          liveSourceIds: input.liveSourceIds,
          attempts: 0,
          nextAttemptAt: new Date(0).toISOString(),
          quarantined: false,
          receivedAt: new Date().toISOString(),
          deletedCount: 0,
        });
        return;
      }
      nextGeneratedId += 1;
      const id = `generated-${nextGeneratedId}`;
      rows.set(id, {
        tenantId: input.tenantId,
        id,
        source: input.source,
        containerRef: input.containerRef,
        liveSourceIds: input.liveSourceIds,
        attempts: 0,
        nextAttemptAt: new Date(0).toISOString(),
        lastError: null,
        quarantined: false,
        receivedAt: new Date().toISOString(),
        deletedCount: 0,
      });
    }),
    listPendingContainerRefs: vi.fn(async (): Promise<PendingContainerRef[]> => {
      const seen = new Map<string, PendingContainerRef>();
      for (const row of rows.values()) {
        seen.set(`${row.tenantId}|${row.containerRef}`, { tenantId: row.tenantId, containerRef: row.containerRef });
      }
      return [...seen.values()];
    }),
    claimDue: vi.fn(async (tenantId: string, containerRef: string, asOf: Date) => {
      const claimed = [...rows.values()].filter(
        (row) =>
          row.tenantId === tenantId &&
          row.containerRef === containerRef &&
          !row.quarantined &&
          new Date(row.nextAttemptAt).getTime() <= asOf.getTime(),
      );

      const leaseUntil = new Date(asOf.getTime() + MANIFEST_RECONCILIATION_CLAIM_LEASE_MS).toISOString();
      return claimed.map((row) => {
        const leased = { ...row, nextAttemptAt: leaseUntil };
        rows.set(row.id, leased);
        return leased;
      });
    }),
    // Every terminal write below is GUARDED by receivedAt — mirrors the real
    // PgManifestReconciliationStore's `WHERE ... AND received_at = $N`
    // (manifest-reconciliation-store.ts's `delete` doc comment): a no-op,
    // not an error, if a concurrent `enqueue` has since superseded this row
    // (its receivedAt no longer matches what the caller claimed).
    reschedule: vi.fn(async (input: ManifestReconciliationRescheduleInput) => {
      rescheduleCalls.push(input);
      const existing = rows.get(input.id);
      if (!existing || existing.receivedAt !== input.receivedAt) return;
      rows.set(input.id, {
        ...existing,
        attempts: input.attempts,
        nextAttemptAt: input.nextAttemptAt,
        lastError: input.lastError,
        deletedCount: input.deletedCount,
      });
    }),
    delete: vi.fn(async (tenantId: string, id: string, receivedAt: string) => {
      deleteCalls.push({ tenantId, id });
      const existing = rows.get(id);
      if (!existing || existing.receivedAt !== receivedAt) return;
      rows.delete(id);
    }),
    discard: vi.fn(async (tenantId: string, id: string, receivedAt: string) => {
      discardCalls.push({ tenantId, id });
      const existing = rows.get(id);
      if (!existing || existing.receivedAt !== receivedAt) return;
      rows.delete(id);
    }),
    quarantine: vi.fn(async (tenantId: string, id: string, lastError: string | null, receivedAt: string) => {
      quarantineCalls.push({ tenantId, id, lastError });
      const existing = rows.get(id);
      if (!existing || existing.receivedAt !== receivedAt) return;
      rows.set(id, {
        ...existing,
        quarantined: true,
        nextAttemptAt: MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT,
        lastError,
      });
    }),
    countQuarantined: vi.fn(async (tenantId: string, containerRef: string): Promise<number> => {
      return [...rows.values()].filter(
        (row) => row.tenantId === tenantId && row.containerRef === containerRef && row.quarantined,
      ).length;
    }),
  };

  return { store, rows, enqueueCalls, rescheduleCalls, deleteCalls, discardCalls, quarantineCalls };
}

/** An in-memory `DocumentStatusStore` keyed on `(tenantId, source,
 *  sourceId)` — mirrors `fakeSyncStateStore`'s shape/conventions (upsert
 *  semantics, scriptable failure). `recordAttempt` reproduces the real
 *  `PgDocumentStatusStore`'s ON CONFLICT behavior exactly: a failed
 *  attempt's write never regresses an already-recorded `lastSuccessAt`.
 *  `throwOnRecordAttemptCall` scripts a failure on a given 1-indexed call —
 *  the write-failure-resilience tests need a store whose write throws AFTER
 *  the document itself was already indexed/failed, to prove the indexing
 *  outcome is unaffected by a status-write failure. */
export function fakeDocumentStatusStore(options?: { throwOnRecordAttemptCall?: number }) {
  const rows = new Map<string, DocumentStatusRow>();
  const recordAttemptCalls: RecordDocumentStatusAttemptInput[] = [];
  let recordAttemptCallCount = 0;

  const store: DocumentStatusStore = {
    recordAttempt: vi.fn(async (input: RecordDocumentStatusAttemptInput) => {
      recordAttemptCallCount += 1;
      recordAttemptCalls.push(input);
      if (options?.throwOnRecordAttemptCall === recordAttemptCallCount) {
        throw new Error(`fakeDocumentStatusStore: scripted recordAttempt failure on call #${recordAttemptCallCount}`);
      }
      const key = documentStatusRowKey(input.tenantId, input.source, input.sourceId);
      const existing = rows.get(key);
      rows.set(key, {
        tenantId: input.tenantId,
        source: input.source,
        sourceId: input.sourceId,
        containerKey: input.containerKey,
        spaceKey: input.spaceKey,
        title: input.title,
        lastAttemptedAt: input.attemptedAt,
        lastSuccessAt: input.success ? input.attemptedAt : (existing?.lastSuccessAt ?? null),
        lastError: input.success ? null : input.error,
      });
    }),
    recordSuccessIfFailing: vi.fn((input) => {
      const key = documentStatusRowKey(input.tenantId, input.source, input.sourceId);
      const existing = rows.get(key);
      if (existing?.lastError) {
        rows.set(key, { ...existing, lastAttemptedAt: input.attemptedAt, lastSuccessAt: input.attemptedAt, lastError: null });
      }
      return Promise.resolve();
    }),
    listFailingByContainer: vi.fn((tenantId: string, connectorInstance: string, containerKey: string, limit: number) => {
      const failing = [...rows.values()]
        .filter(
          (row) =>
            row.tenantId === tenantId &&
            row.sourceId.startsWith(`${connectorInstance}:`) &&
            row.containerKey === containerKey &&
            (row.lastSuccessAt === null || row.lastSuccessAt < row.lastAttemptedAt),
        )
        .sort((a, b) => (a.lastAttemptedAt === b.lastAttemptedAt ? (a.sourceId < b.sourceId ? 1 : -1) : a.lastAttemptedAt < b.lastAttemptedAt ? 1 : -1));
      return Promise.resolve({ rows: failing.slice(0, limit), total: failing.length });
    }),
    // Replicates `PgDocumentStatusStore.listByTenant`'s real filter/sort/
    // cursor semantics in memory (not just a bare filter-by-tenant) — the
    // fake is the thing `list-document-status.test.ts`'s filter/pagination
    // assertions actually exercise; `pg-document-status-store.integration.
    // test.ts` separately proves the REAL SQL honors the same contract
    // against a real Postgres instance (rule-testing rule 7 — integration
    // tests verify wiring/real-dependency behavior, not business logic
    // already covered here).
    listByTenant: vi.fn(async (tenantId: string, source: string, opts: ListDocumentStatusOpts) => {
      const windowed = listDocumentStatusWindow([...rows.values()], tenantId, source, opts);

      const hasMore = windowed.length > opts.limit;
      const pageRows = hasMore ? windowed.slice(0, opts.limit) : windowed;

      const result: { rows: DocumentStatusRow[]; nextCursor?: string } = { rows: pageRows };
      if (hasMore) {
        const last = pageRows[pageRows.length - 1]!;
        result.nextCursor = encodeCompositeCursor("lastAttemptedAt", last.lastAttemptedAt, last.sourceId);
      }
      return result;
    }),
  };

  return { store, rows, recordAttemptCalls };
}

const orNull = <T>(value: T | null | undefined): T | null => value ?? null;

function pushInboxRowFromInput(input: PushInboxEnqueueInput, id: string, seq: number): PushInboxRow {
  return {
    tenantId: input.tenantId,
    id,
    source: input.source,
    containerRef: input.containerRef,
    event: input.event,
    attempts: 0,
    nextAttemptAt: new Date(0).toISOString(),
    lastError: null,
    receivedAt: new Date(seq).toISOString(),
    scopes: orNull(input.scopes),
    visibility: orNull(input.visibility),
    ownerSubject: orNull(input.ownerSubject),
    groupId: orNull(input.groupId),
    sharedBy: orNull(input.sharedBy),
    sharedAt: orNull(input.sharedAt),
    expiresAt: orNull(input.expiresAt),
  };
}

function listDocumentStatusWindow(all: DocumentStatusRow[], tenantId: string, source: string, opts: ListDocumentStatusOpts): DocumentStatusRow[] {
  let matched = all.filter((row) => row.tenantId === tenantId && row.source === source);

  const needle = opts.filter?.search?.toLowerCase();
  if (needle) {
    matched = matched.filter(
      (row) => (row.title ?? "").toLowerCase().includes(needle) || (row.spaceKey ?? "").toLowerCase().includes(needle),
    );
  }
  if (opts.filter?.needsAttentionOnly) {
    matched = matched.filter((row) => row.lastSuccessAt === null || row.lastSuccessAt < row.lastAttemptedAt);
  }

  // Newest-attempt-first, same `(lastAttemptedAt, sourceId) DESC` order
  // the real adapter's `ORDER BY` clause uses.
  matched.sort((a, b) => {
    if (a.lastAttemptedAt !== b.lastAttemptedAt) {
      return a.lastAttemptedAt < b.lastAttemptedAt ? 1 : -1;
    }
    return a.sourceId < b.sourceId ? 1 : -1;
  });

  const cursor = opts.cursor ? decodeCompositeCursor("lastAttemptedAt", opts.cursor) : null;
  return cursor
    ? matched.filter(
        (row) =>
          row.lastAttemptedAt < cursor.sortKey || (row.lastAttemptedAt === cursor.sortKey && row.sourceId < cursor.id),
      )
    : matched;
}

function documentStatusRowKey(tenantId: string, source: string, sourceId: string): string {
  return `${tenantId}|${source}|${sourceId}`;
}
