// Unit tests for DeliverManifestReconciliations (docs/plans/plan-webhook-
// completion.md Phase 3). Faked ManifestReconciliationStore + faked
// indexing/app ports — per rule-testing rule 4, fakes only at ports. Mirrors
// deliver-push-events.test.ts's exact fake-based style (fixedClock/
// fixedRandomSource/fakeDocumentIngest), whose own fake store already
// exposes listPendingContainerRefs/claimDue as independently mockable
// seams — the same shape this file's fakeManifestReconciliationStore
// mirrors.

import { describe, expect, it, vi } from "vitest";

import { TRANSIENT_FAILURE_QUARANTINE_CEILING } from "../domain/retry-policy.js";
import {
  MANIFEST_RECONCILIATION_CLAIM_LEASE_MS,
  MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT,
} from "../domain/manifest-reconciliation-store.js";
import { qualifySourceId } from "../domain/instance-identity.js";
import { DeliverManifestReconciliations, type ReconciliationOutcome } from "./deliver-manifest-reconciliations.js";
import { fakeDocumentIngest, fakeManifestReconciliationStore, fixedClock, fixedRandomSource, makeManifestReconciliationRow } from "./test-support.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const CONTAINER_REF = "22222222-2222-2222-2222-222222222222";
const OTHER_CONTAINER_REF = "33333333-3333-3333-3333-333333333333";
const NOW_ISO = "2026-08-05T00:00:00.000Z";

function makeDeps(overrides?: {
  manifestReconciliationStore?: ReturnType<typeof fakeManifestReconciliationStore>["store"];
  documentIngest?: ReturnType<typeof fakeDocumentIngest>;
  isReconciliationEligible?: (tenantId: string, containerRef: string) => Promise<boolean>;
  now?: string;
  randomValue?: number;
}) {
  const onOutcome = vi.fn();
  const onReconciliationLagTick = vi.fn();
  const onDeleteIssued = vi.fn();
  const onReconciliationCompleted = vi.fn();
  return {
    deps: {
      manifestReconciliationStore: overrides?.manifestReconciliationStore ?? fakeManifestReconciliationStore().store,
      documentIngest: overrides?.documentIngest ?? fakeDocumentIngest(),
      isReconciliationEligible: overrides?.isReconciliationEligible ?? (async () => true),
      onReconciliationCompleted,
      clock: fixedClock(overrides?.now ?? NOW_ISO),
      randomSource: fixedRandomSource(overrides?.randomValue ?? 0.5),
      onOutcome,
      onReconciliationLagTick,
      onDeleteIssued,
    },
    onOutcome,
    onReconciliationLagTick,
    onDeleteIssued,
    onReconciliationCompleted,
  };
}

describe("DeliverManifestReconciliations", () => {
  it("deletes exactly the ids diffSweepDeletes computes, then deletes the row and calls onReconciliationCompleted with the right count", async () => {
    const row = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: ["keep-1"],
    });
    const { store, rows } = fakeManifestReconciliationStore([row]);
    const documentIngest = fakeDocumentIngest({
      listDocumentRefsResult: [
        { sourceID: qualifySourceId(CONTAINER_REF, "keep-1") },
        { sourceID: qualifySourceId(CONTAINER_REF, "gone-1") },
        { sourceID: qualifySourceId(CONTAINER_REF, "gone-2") },
      ],
    });
    const { deps, onOutcome, onReconciliationCompleted } = makeDeps({ manifestReconciliationStore: store, documentIngest });

    await new DeliverManifestReconciliations(deps).execute();

    expect(documentIngest.deleteDocumentCalls).toEqual(
      expect.arrayContaining([
        { tenantID: TENANT_ID, source: "webhook", sourceID: qualifySourceId(CONTAINER_REF, "gone-1") },
        { tenantID: TENANT_ID, source: "webhook", sourceID: qualifySourceId(CONTAINER_REF, "gone-2") },
      ]),
    );
    expect(documentIngest.deleteDocumentCalls).toHaveLength(2);
    expect(rows.has(row.id)).toBe(false); // deleted on success
    expect(onOutcome).toHaveBeenCalledWith("done", TENANT_ID, CONTAINER_REF);
    expect(onReconciliationCompleted).toHaveBeenCalledWith(TENANT_ID, CONTAINER_REF, { deletedCount: 2, error: null });
  });

  it("never loses a superseding manifest that lands mid-drain — the stale drain's terminal delete is a no-op, and the fresh row survives to be picked up on the next tick", async () => {
    const row = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: ["stale-live"],
    });
    const { store, rows } = fakeManifestReconciliationStore([row]);
    const documentIngest = fakeDocumentIngest({
      listDocumentRefsResult: [{ sourceID: qualifySourceId(CONTAINER_REF, "gone-1") }],
    });
    // Simulate a second manifest webhook (a corrected/updated full_sync)
    // landing for the SAME container while this drain is still mid-flight —
    // enqueue's upsert reuses the same row id but stamps a fresh receivedAt.
    documentIngest.deleteDocument = vi.fn(async (tenantID: string, source: string, sourceID: string) => {
      await store.enqueue({
        tenantId: TENANT_ID,
        source: "webhook",
        containerRef: CONTAINER_REF,
        liveSourceIds: ["fresh-live"],
      });
      documentIngest.deleteDocumentCalls.push({ tenantID, source, sourceID });
    });
    const { deps, onOutcome, onReconciliationCompleted } = makeDeps({ manifestReconciliationStore: store, documentIngest });

    await new DeliverManifestReconciliations(deps).execute();

    // The stale drain still reports "done" for the manifest it was actually
    // processing — that part of its own work genuinely succeeded.
    expect(onOutcome).toHaveBeenCalledWith("done", TENANT_ID, CONTAINER_REF);
    expect(onReconciliationCompleted).toHaveBeenCalledWith(TENANT_ID, CONTAINER_REF, { deletedCount: 1, error: null });
    // But the row itself must NOT have been deleted — the superseding
    // manifest (liveSourceIds: ["fresh-live"]) is still there, untouched,
    // ready to be claimed on the next tick. Before the fix, the stale
    // delete(tenantId, row.id) call was unconditional and silently removed
    // this row, permanently discarding the fresh manifest.
    const remaining = rows.get(row.id);
    expect(remaining).toBeDefined();
    expect(remaining?.liveSourceIds).toEqual(["fresh-live"]);
    expect(remaining?.attempts).toBe(0); // enqueue's own reset, never touched by the stale delete
  });

  it("claimDue sets nextAttemptAt to asOf + 30 minutes — the manifest-reconciliation-specific lease, distinct from push-inbox's 5-minute one", async () => {
    expect(MANIFEST_RECONCILIATION_CLAIM_LEASE_MS).toBe(30 * 60 * 1000);

    const row = makeManifestReconciliationRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, liveSourceIds: [] });
    const { store } = fakeManifestReconciliationStore([row]);
    const asOf = new Date(NOW_ISO);

    const [claimed] = await store.claimDue(TENANT_ID, CONTAINER_REF, asOf);

    expect(claimed?.nextAttemptAt).toBe(new Date(asOf.getTime() + 30 * 60 * 1000).toISOString());
  });

  it("filters the tenant's indexed set to exactly this container's prefix — never includes another container's or another source's ids", async () => {
    const row = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: [], // nothing declared live -> everything indexed under THIS container should be deleted
    });
    const { store } = fakeManifestReconciliationStore([row]);
    const documentIngest = fakeDocumentIngest({
      listDocumentRefsResult: [
        { sourceID: qualifySourceId(CONTAINER_REF, "mine") },
        { sourceID: qualifySourceId(OTHER_CONTAINER_REF, "not-mine") },
        { sourceID: "some-other-connectors-plain-id" },
      ],
    });
    const { deps } = makeDeps({ manifestReconciliationStore: store, documentIngest });

    await new DeliverManifestReconciliations(deps).execute();

    expect(documentIngest.deleteDocumentCalls).toEqual([
      { tenantID: TENANT_ID, source: "webhook", sourceID: qualifySourceId(CONTAINER_REF, "mine") },
    ]);
  });

  it("calls isReconciliationEligible with the row's own tenantId and containerRef — never re-derived from an unscoped lookup", async () => {
    const row = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: ["keep-1"],
    });
    const { store } = fakeManifestReconciliationStore([row]);
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [{ sourceID: qualifySourceId(CONTAINER_REF, "keep-1") }] });
    const isReconciliationEligible = vi.fn(async () => true);
    const { deps } = makeDeps({ manifestReconciliationStore: store, documentIngest, isReconciliationEligible });

    await new DeliverManifestReconciliations(deps).execute();

    expect(isReconciliationEligible).toHaveBeenCalledWith(TENANT_ID, CONTAINER_REF);
  });

  it("discards an ineligible row without deleting anything, and increments the discarded outcome exactly once", async () => {
    const row = makeManifestReconciliationRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, liveSourceIds: [] });
    const { store, rows, discardCalls } = fakeManifestReconciliationStore([row]);
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [{ sourceID: qualifySourceId(CONTAINER_REF, "x") }] });
    const { deps, onOutcome } = makeDeps({
      manifestReconciliationStore: store,
      documentIngest,
      isReconciliationEligible: async () => false,
    });

    await new DeliverManifestReconciliations(deps).execute();

    expect(discardCalls).toEqual([{ tenantId: TENANT_ID, id: row.id }]);
    expect(rows.has(row.id)).toBe(false);
    expect(documentIngest.deleteDocumentCalls).toHaveLength(0);

    const discardedCalls = (onOutcome.mock.calls as [ReconciliationOutcome, string, string][]).filter(
      ([outcome]) => outcome === "discarded",
    );
    expect(discardedCalls).toEqual([["discarded", TENANT_ID, CONTAINER_REF]]);
  });

  it("reschedules via the real retry-policy.ts functions on a deleteDocument failure mid-loop, and does not delete the row", async () => {
    const row = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: [],
      attempts: 0,
    });
    const { store, rows, rescheduleCalls } = fakeManifestReconciliationStore([row]);
    const documentIngest = fakeDocumentIngest({
      listDocumentRefsResult: [{ sourceID: qualifySourceId(CONTAINER_REF, "boom") }],
      // fakeDocumentIngest only scripts indexDocument's implementation —
      // deleteDocument is separately overridden below.
    });
    documentIngest.deleteDocument = vi.fn(async () => {
      throw new Error("delete exploded");
    });
    // 0.5 -> applyJitter's "no jitter" midpoint -> exactly RETRY_BACKOFF_BASE_MS (30s).
    const { deps } = makeDeps({ manifestReconciliationStore: store, documentIngest, randomValue: 0.5 });

    await new DeliverManifestReconciliations(deps).execute();

    expect(rows.has(row.id)).toBe(true); // never deleted on failure
    expect(rescheduleCalls).toHaveLength(1);
    expect(rescheduleCalls[0]?.attempts).toBe(1);
    expect(rescheduleCalls[0]?.lastError).toContain("delete exploded");
    expect(rescheduleCalls[0]?.nextAttemptAt).toBe(new Date(new Date(NOW_ISO).getTime() + 30_000).toISOString());
  });

  it("stops at the first failing id mid-loop, counting only the deletes that actually succeeded before it — never a later id", async () => {
    const row = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: [],
      attempts: 0,
    });
    const { store, rescheduleCalls } = fakeManifestReconciliationStore([row]);
    const documentIngest = fakeDocumentIngest({
      listDocumentRefsResult: [
        { sourceID: qualifySourceId(CONTAINER_REF, "ok-1") },
        { sourceID: qualifySourceId(CONTAINER_REF, "boom") },
        { sourceID: qualifySourceId(CONTAINER_REF, "never-reached") },
      ],
    });
    documentIngest.deleteDocument = vi.fn(async (tenantID: string, source: string, sourceID: string) => {
      if (sourceID === qualifySourceId(CONTAINER_REF, "boom")) {
        throw new Error("delete exploded");
      }
      documentIngest.deleteDocumentCalls.push({ tenantID, source, sourceID });
    });
    const { deps } = makeDeps({ manifestReconciliationStore: store, documentIngest, randomValue: 0.5 });

    await new DeliverManifestReconciliations(deps).execute();

    expect(documentIngest.deleteDocumentCalls).toEqual([{ tenantID: TENANT_ID, source: "webhook", sourceID: qualifySourceId(CONTAINER_REF, "ok-1") }]);
    expect(rescheduleCalls).toHaveLength(1);
    expect(rescheduleCalls[0]?.deletedCount).toBe(1);
  });

  it("treats a deleteDocument rejection with an undefined reason as a real failure — never silently reported as success", async () => {
    const row = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: [],
      attempts: 0,
    });
    const { store, rows, rescheduleCalls } = fakeManifestReconciliationStore([row]);
    const documentIngest = fakeDocumentIngest({
      listDocumentRefsResult: [{ sourceID: qualifySourceId(CONTAINER_REF, "boom") }],
    });
    // eslint-disable-next-line prefer-promise-reject-errors -- deliberately an undefined reason, the exact edge case this test targets.
    documentIngest.deleteDocument = vi.fn(async () => Promise.reject(undefined));
    const { deps, onOutcome } = makeDeps({ manifestReconciliationStore: store, documentIngest, randomValue: 0.5 });

    await new DeliverManifestReconciliations(deps).execute();

    expect(rows.has(row.id)).toBe(true); // never deleted — a real failure, not treated as success
    expect(onOutcome).not.toHaveBeenCalledWith("done", TENANT_ID, CONTAINER_REF);
    expect(rescheduleCalls).toHaveLength(1);
    expect(rescheduleCalls[0]?.lastError).toBe("undefined");
  });

  it("quarantines a row once attempts crosses TRANSIENT_FAILURE_QUARANTINE_CEILING — sets quarantined, increments the quarantined outcome, and calls onReconciliationCompleted with the error", async () => {
    const row = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: [],
      attempts: TRANSIENT_FAILURE_QUARANTINE_CEILING - 1,
    });
    const { store, rows, quarantineCalls } = fakeManifestReconciliationStore([row]);
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [{ sourceID: qualifySourceId(CONTAINER_REF, "still-failing") }] });
    documentIngest.deleteDocument = vi.fn(async () => {
      throw new Error("still failing");
    });
    const { deps, onOutcome, onReconciliationCompleted } = makeDeps({ manifestReconciliationStore: store, documentIngest });

    await new DeliverManifestReconciliations(deps).execute();

    expect(quarantineCalls).toEqual([{ tenantId: TENANT_ID, id: row.id, lastError: "still failing" }]);
    expect(rows.get(row.id)?.quarantined).toBe(true);
    expect(rows.get(row.id)?.nextAttemptAt).toBe(MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT);
    // The error that actually triggered quarantine, not a stale value from a
    // prior reschedule() — this row went straight from attempts=CEILING-1 to
    // quarantine, so reschedule() never ran and this is the only write.
    expect(rows.get(row.id)?.lastError).toBe("still failing");
    expect(onOutcome).toHaveBeenCalledWith("quarantined", TENANT_ID, CONTAINER_REF);
    expect(onReconciliationCompleted).toHaveBeenCalledWith(
      TENANT_ID,
      CONTAINER_REF,
      expect.objectContaining({ error: expect.stringContaining("still failing") }),
    );
  });

  it("never re-claims a quarantined row on a subsequent tick", async () => {
    const quarantinedRow = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: [],
      attempts: TRANSIENT_FAILURE_QUARANTINE_CEILING,
      nextAttemptAt: MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT,
      quarantined: true,
      lastError: "already quarantined",
    });
    const { store } = fakeManifestReconciliationStore([quarantinedRow]);
    const documentIngest = fakeDocumentIngest();
    const { deps } = makeDeps({ manifestReconciliationStore: store, documentIngest });

    await new DeliverManifestReconciliations(deps).execute();

    expect(documentIngest.deleteDocumentCalls).toHaveLength(0);
  });

  it("a retried row with partial prior deletes simply re-diffs and re-deletes on the next attempt, and reports the CUMULATIVE deletedCount across both attempts", async () => {
    // First attempt: two ids to delete, the second one fails.
    const row = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: [],
      attempts: 0,
    });
    const { store, rows } = fakeManifestReconciliationStore([row]);
    const documentIngest = fakeDocumentIngest({
      listDocumentRefsResult: [
        { sourceID: qualifySourceId(CONTAINER_REF, "a") },
        { sourceID: qualifySourceId(CONTAINER_REF, "b") },
      ],
    });
    let callCount = 0;
    documentIngest.deleteDocument = vi.fn(async (tenantID: string, source: string, sourceID: string) => {
      callCount += 1;
      if (callCount === 2) throw new Error("transient blip");
      documentIngest.deleteDocumentCalls.push({ tenantID, source, sourceID });
    });
    const { deps, onReconciliationCompleted } = makeDeps({ manifestReconciliationStore: store, documentIngest, randomValue: 0.5 });

    await new DeliverManifestReconciliations(deps).execute();

    // "a" deleted, "b" failed and was rescheduled — the row still exists.
    expect(documentIngest.deleteDocumentCalls).toEqual([
      { tenantID: TENANT_ID, source: "webhook", sourceID: qualifySourceId(CONTAINER_REF, "a") },
    ]);
    const rescheduled = [...rows.values()][0]!;
    expect(rescheduled.attempts).toBe(1);
    // The row's own persisted running total already reflects "a"'s delete —
    // this is what the next attempt seeds its count from, not 0.
    expect(rescheduled.deletedCount).toBe(1);

    // Second tick: retry — "a" is already gone from the live index (its
    // deleteDocument already committed), "b" is still there. Re-diffing
    // re-issues exactly "b", never re-attempts "a".
    documentIngest.listDocumentRefs = vi.fn(async () => [{ sourceID: qualifySourceId(CONTAINER_REF, "b") }]);
    documentIngest.deleteDocument = vi.fn(async (tenantID: string, source: string, sourceID: string) => {
      documentIngest.deleteDocumentCalls.push({ tenantID, source, sourceID });
    });
    const secondTickDeps = { ...deps, clock: fixedClock("2026-08-05T01:00:00.000Z") };

    await new DeliverManifestReconciliations(secondTickDeps).execute();

    // The shared deleteDocumentCalls array now carries BOTH ticks' calls —
    // "a" (first tick) then "b" (second tick) — proving "b" was re-issued
    // exactly once on retry, never a duplicate "a".
    expect(documentIngest.deleteDocumentCalls).toEqual([
      { tenantID: TENANT_ID, source: "webhook", sourceID: qualifySourceId(CONTAINER_REF, "a") },
      { tenantID: TENANT_ID, source: "webhook", sourceID: qualifySourceId(CONTAINER_REF, "b") },
    ]);
    expect(rows.has(row.id)).toBe(false); // fully succeeded and deleted on the second tick
    // The completed count is the TOTAL across both attempts (2), not just
    // the second attempt's own local count (1) — the bug this test guards.
    expect(onReconciliationCompleted).toHaveBeenCalledWith(TENANT_ID, CONTAINER_REF, { deletedCount: 2, error: null });
  });

  it("calls documentIngest.listDocumentRefs exactly once per tenant per tick, even with multiple pending containers for that tenant", async () => {
    const rowA = makeManifestReconciliationRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, liveSourceIds: [] });
    const rowB = makeManifestReconciliationRow({ tenantId: TENANT_ID, containerRef: OTHER_CONTAINER_REF, liveSourceIds: [] });
    const { store } = fakeManifestReconciliationStore([rowA, rowB]);
    const documentIngest = fakeDocumentIngest();
    const { deps } = makeDeps({ manifestReconciliationStore: store, documentIngest });

    await new DeliverManifestReconciliations(deps).execute();

    expect(documentIngest.listDocumentRefs).toHaveBeenCalledTimes(1);
    expect(documentIngest.listDocumentRefs).toHaveBeenCalledWith(TENANT_ID, "webhook");
  });

  it("does nothing for a container whose only row is not yet due", async () => {
    const row = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: [],
      nextAttemptAt: "2099-01-01T00:00:00.000Z",
    });
    const { store, rows } = fakeManifestReconciliationStore([row]);
    const documentIngest = fakeDocumentIngest();
    const { deps } = makeDeps({ manifestReconciliationStore: store, documentIngest });

    await new DeliverManifestReconciliations(deps).execute();

    expect(documentIngest.deleteDocumentCalls).toHaveLength(0);
    expect(rows.has(row.id)).toBe(true);
  });

  it("isolates one tenant's listDocumentRefs failure from another tenant's processing this tick", async () => {
    const otherTenantId = "44444444-4444-4444-4444-444444444444";
    const failingRow = makeManifestReconciliationRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, liveSourceIds: [] });
    const okRow = makeManifestReconciliationRow({ tenantId: otherTenantId, containerRef: OTHER_CONTAINER_REF, liveSourceIds: [] });
    const { store, rows } = fakeManifestReconciliationStore([failingRow, okRow]);
    const documentIngest = fakeDocumentIngest();
    documentIngest.listDocumentRefs = vi.fn(async (tenantID: string) => {
      if (tenantID === TENANT_ID) throw new Error("indexing unreachable");
      return [{ sourceID: qualifySourceId(OTHER_CONTAINER_REF, "x") }];
    });
    const { deps } = makeDeps({ manifestReconciliationStore: store, documentIngest });

    await new DeliverManifestReconciliations(deps).execute();

    // The other tenant's container still got fully processed (nothing to
    // delete since its live set is empty and its only indexed doc "x" is
    // NOT declared live -> deleted -> row removed).
    expect(rows.has(okRow.id)).toBe(false);
    // The failing tenant's row was never touched (claimDue was never
    // reached for it because listDocumentRefs threw first).
    expect(rows.has(failingRow.id)).toBe(true);
  });
});

describe("ManifestReconciliationStore enqueue — upsert semantics (store-level, per plan's own 'this can be a store-level or app-level test' allowance)", () => {
  it("a second enqueue for a container with an already-pending row replaces it in place, not adding a second row", async () => {
    const { store, rows } = fakeManifestReconciliationStore();

    await store.enqueue({ tenantId: TENANT_ID, source: "webhook", containerRef: CONTAINER_REF, liveSourceIds: ["a"] });
    expect(rows.size).toBe(1);

    await store.enqueue({ tenantId: TENANT_ID, source: "webhook", containerRef: CONTAINER_REF, liveSourceIds: ["b", "c"] });

    expect(rows.size).toBe(1);
    const [row] = [...rows.values()];
    expect(row?.liveSourceIds).toEqual(["b", "c"]);
  });

  it("a second enqueue un-quarantines a previously-quarantined row for that container", async () => {
    const quarantinedRow = makeManifestReconciliationRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      liveSourceIds: ["stale"],
      quarantined: true,
      attempts: TRANSIENT_FAILURE_QUARANTINE_CEILING,
      nextAttemptAt: MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT,
      lastError: "previously quarantined",
    });
    const { store, rows } = fakeManifestReconciliationStore([quarantinedRow]);

    await store.enqueue({ tenantId: TENANT_ID, source: "webhook", containerRef: CONTAINER_REF, liveSourceIds: ["fresh"] });

    expect(rows.size).toBe(1);
    const [row] = [...rows.values()];
    expect(row?.quarantined).toBe(false);
    expect(row?.attempts).toBe(0);
    expect(row?.liveSourceIds).toEqual(["fresh"]);
  });
});
