// Unit tests for DeliverPushEvents (spec-webhook-connector.md "Durable inbox
// — what `202` means"). Faked PushInboxStore + faked indexing/app ports —
// per rule-testing rule 4, fakes only at ports. Sits beside
// run-due-syncs.test.ts/sync-container.test.ts, mirroring their exact
// fake-based style (fixedClock/fixedRandomSource/fakeDocumentIngest).

import type { ContextDefaults } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import { TRANSIENT_FAILURE_QUARANTINE_CEILING } from "../domain/retry-policy.js";
import type { SyncEvent } from "../domain/spi.js";
import { PARKED_NEXT_ATTEMPT_AT } from "../domain/push-inbox-store.js";
import { DeliverPushEvents } from "./deliver-push-events.js";
import { fakeDocumentIngest, fakePushInboxStore, fixedClock, fixedRandomSource, makePushInboxRow } from "./test-support.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const CONTAINER_REF = "22222222-2222-2222-2222-222222222222";
const NOW_ISO = "2026-08-05T00:00:00.000Z";

const UPSERT_EVENT_DOCUMENT = {
  sourceId: "42",
  sourceUrl: "https://example.com/42",
  title: "A title",
  content: "hello world",
  format: "plaintext" as const,
  assertedAt: "2026-08-01T00:00:00.000Z",
  metadata: {},
};

const UPSERT_EVENT: SyncEvent = {
  type: "upsert",
  document: UPSERT_EVENT_DOCUMENT,
};

const DEFAULT_CONTEXT_DEFAULTS: ContextDefaults = { scopes: ["global"], trustTier: 3, sensitivity: "internal" };

function makeDeps(overrides?: {
  pushInboxStore?: ReturnType<typeof fakePushInboxStore>["store"];
  documentIngest?: ReturnType<typeof fakeDocumentIngest>;
  resolveContextDefaults?: (containerRef: string) => Promise<ContextDefaults>;
  now?: string;
  randomValue?: number;
}) {
  const onInboxDrainTick = vi.fn();
  const onRowParked = vi.fn();
  const onDeliverySucceeded = vi.fn();
  const onDeliveryError = vi.fn();
  return {
    deps: {
      pushInboxStore: overrides?.pushInboxStore ?? fakePushInboxStore().store,
      documentIngest: overrides?.documentIngest ?? fakeDocumentIngest(),
      resolveContextDefaults: overrides?.resolveContextDefaults ?? (async () => DEFAULT_CONTEXT_DEFAULTS),
      clock: fixedClock(overrides?.now ?? NOW_ISO),
      randomSource: fixedRandomSource(overrides?.randomValue ?? 0.5),
      onInboxDrainTick,
      onRowParked,
      onDeliverySucceeded,
      onDeliveryError,
    },
    onInboxDrainTick,
    onRowParked,
    onDeliverySucceeded,
    onDeliveryError,
  };
}

describe("DeliverPushEvents", () => {
  it("delivers a due upsert row to indexDocument, qualifying sourceId with the containerRef, and deletes the row on success", async () => {
    const row = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT });
    const { store, rows } = fakePushInboxStore([row]);
    const documentIngest = fakeDocumentIngest();
    const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

    await new DeliverPushEvents(deps).execute();

    expect(documentIngest.indexDocumentCalls).toHaveLength(1);
    expect(documentIngest.indexDocumentCalls[0]).toMatchObject({
      tenantId: TENANT_ID,
      source: "webhook",
      sourceID: `${CONTAINER_REF}:42`,
      contextDefaults: DEFAULT_CONTEXT_DEFAULTS,
      containerKey: CONTAINER_REF, // A6: the webhook container id is the policy key
    });
    expect(rows.has(row.id)).toBe(false); // deleted on success
  });

  it("calls onDeliverySucceeded once per successfully delivered row, after the delete already committed (health surface's 'last delivered' bridge)", async () => {
    const row = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT });
    const { store } = fakePushInboxStore([row]);
    const { deps, onDeliverySucceeded } = makeDeps({ pushInboxStore: store, now: "2026-08-05T00:00:05.000Z" });

    await new DeliverPushEvents(deps).execute();

    expect(onDeliverySucceeded).toHaveBeenCalledWith(TENANT_ID, CONTAINER_REF, "2026-08-05T00:00:05.000Z");
  });

  it("awaits a Promise-returning onDeliverySucceeded before execute() resolves (regression: a caller observing the row deleted must also observe the bookkeeping write committed, not a race)", async () => {
    const row = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT });
    const { store } = fakePushInboxStore([row]);

    // A deferred promise standing in for a real composition-root bridge
    // (e.g. `webhookContainerStore.recordDelivered(...)`) that hasn't
    // settled yet — proves `deliverOne` really awaits the callback's
    // returned promise rather than firing it and moving on.
    let resolveBookkeeping!: () => void;
    let bookkeepingCommitted = false;
    const bookkeeping = new Promise<void>((resolve) => {
      resolveBookkeeping = () => {
        bookkeepingCommitted = true;
        resolve();
      };
    });
    const onDeliverySucceeded = vi.fn(() => bookkeeping);

    const { deps } = makeDeps({ pushInboxStore: store, now: "2026-08-05T00:00:05.000Z" });
    const execution = new DeliverPushEvents({ ...deps, onDeliverySucceeded }).execute();

    // Let any already-queued microtasks run without letting execute()'s
    // await on `bookkeeping` be satisfied — if deliverOne DIDN'T await the
    // callback, execute() would already be resolved at this point.
    await Promise.resolve();
    await Promise.resolve();
    expect(bookkeepingCommitted).toBe(false);

    resolveBookkeeping();
    await execution;

    expect(bookkeepingCommitted).toBe(true);
  });

  it("delivers a due delete row to deleteDocument, qualifying sourceId with the containerRef, and deletes the row on success", async () => {
    const deleteEvent: SyncEvent = { type: "delete", sourceId: "gone" };
    const row = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: deleteEvent });
    const { store, rows } = fakePushInboxStore([row]);
    const documentIngest = fakeDocumentIngest();
    const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

    await new DeliverPushEvents(deps).execute();

    expect(documentIngest.deleteDocumentCalls).toEqual([
      { tenantID: TENANT_ID, source: "webhook", sourceID: `${CONTAINER_REF}:gone` },
    ]);
    expect(rows.has(row.id)).toBe(false);
  });

  it("does nothing for a container whose only row is not yet due (nextAttemptAt in the future)", async () => {
    const row = makePushInboxRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      event: UPSERT_EVENT,
      nextAttemptAt: "2099-01-01T00:00:00.000Z",
    });
    const { store, rows } = fakePushInboxStore([row]);
    const documentIngest = fakeDocumentIngest();
    const { deps, onInboxDrainTick } = makeDeps({ pushInboxStore: store, documentIngest });

    await new DeliverPushEvents(deps).execute();

    expect(documentIngest.indexDocumentCalls).toHaveLength(0);
    expect(rows.has(row.id)).toBe(true); // untouched
    expect(onInboxDrainTick).not.toHaveBeenCalled();
  });

  it("processes multiple due rows for the same container sequentially, in receivedAt order — never concurrently", async () => {
    const rowA = makePushInboxRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      event: { type: "upsert", document: { ...UPSERT_EVENT_DOCUMENT, sourceId: "a" } },
      receivedAt: "2026-08-01T00:00:00.000Z",
    });
    const rowB = makePushInboxRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      event: { type: "upsert", document: { ...UPSERT_EVENT_DOCUMENT, sourceId: "b" } },
      receivedAt: "2026-08-02T00:00:00.000Z",
    });
    const { store } = fakePushInboxStore([rowB, rowA]); // seeded out of order

    const deliveryOrder: string[] = [];
    let concurrentInFlight = 0;
    let sawOverlap = false;
    const documentIngest = fakeDocumentIngest({
      indexDocumentImpl: async (input) => {
        concurrentInFlight += 1;
        if (concurrentInFlight > 1) sawOverlap = true;
        deliveryOrder.push(input.sourceID);
        await Promise.resolve();
        concurrentInFlight -= 1;
        return { documentId: input.sourceID, chunksIndexed: 1 };
      },
    });
    const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

    await new DeliverPushEvents(deps).execute();

    expect(deliveryOrder).toEqual([`${CONTAINER_REF}:a`, `${CONTAINER_REF}:b`]); // receivedAt order, not insertion order
    expect(sawOverlap).toBe(false); // never concurrent
  });

  it("re-resolves fact-context defaults at delivery time via the injected callback — not a value cached from enqueue time", async () => {
    const row = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT });
    const { store } = fakePushInboxStore([row]);
    const documentIngest = fakeDocumentIngest();
    const resolveContextDefaults = vi.fn(async (containerRef: string) => {
      expect(containerRef).toBe(CONTAINER_REF);
      return { scopes: ["from-current-config"], trustTier: 1 as const, sensitivity: "restricted" as const };
    });
    const { deps } = makeDeps({ pushInboxStore: store, documentIngest, resolveContextDefaults });

    await new DeliverPushEvents(deps).execute();

    expect(resolveContextDefaults).toHaveBeenCalledWith(CONTAINER_REF);
    expect(documentIngest.indexDocumentCalls[0]?.contextDefaults).toEqual({
      scopes: ["from-current-config"],
      trustTier: 1,
      sensitivity: "restricted",
    });
  });

  it("calls resolveContextDefaults only once per container per tick, even with multiple due rows", async () => {
    const rowA = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT, receivedAt: "2026-08-01T00:00:00.000Z" });
    const rowB = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT, receivedAt: "2026-08-02T00:00:00.000Z" });
    const { store } = fakePushInboxStore([rowA, rowB]);
    const resolveContextDefaults = vi.fn(async () => DEFAULT_CONTEXT_DEFAULTS);
    const { deps } = makeDeps({ pushInboxStore: store, resolveContextDefaults });

    await new DeliverPushEvents(deps).execute();

    expect(resolveContextDefaults).toHaveBeenCalledTimes(1);
  });

  it("emits onInboxDrainTick with the oldest due row's age in seconds, tenantId, and containerRef", async () => {
    const row = makePushInboxRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      event: UPSERT_EVENT,
      receivedAt: "2026-08-04T23:59:00.000Z", // 60s before NOW_ISO
    });
    const { store } = fakePushInboxStore([row]);
    const { deps, onInboxDrainTick } = makeDeps({ pushInboxStore: store });

    await new DeliverPushEvents(deps).execute();

    expect(onInboxDrainTick).toHaveBeenCalledWith(60, TENANT_ID, CONTAINER_REF);
  });

  it("reschedules a failed delivery with a backoff delay computed via retry-policy.ts's real computeNextAttemptDelayMs, and does not delete the row", async () => {
    const row = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT, attempts: 0 });
    const { store, rows, rescheduleCalls } = fakePushInboxStore([row]);
    const documentIngest = fakeDocumentIngest({
      indexDocumentImpl: async () => {
        throw new Error("indexing exploded");
      },
    });
    // 0.5 -> applyJitter's "no jitter" midpoint -> exactly RETRY_BACKOFF_BASE_MS (30s)
    // for the first (attempts: 0 -> 1) failure.
    const { deps } = makeDeps({ pushInboxStore: store, documentIngest, randomValue: 0.5 });

    await new DeliverPushEvents(deps).execute();

    expect(rows.has(row.id)).toBe(true); // never deleted on failure
    expect(rescheduleCalls).toHaveLength(1);
    expect(rescheduleCalls[0]?.attempts).toBe(1);
    expect(rescheduleCalls[0]?.lastError).toContain("indexing exploded");
    expect(rescheduleCalls[0]?.nextAttemptAt).toBe(new Date(new Date(NOW_ISO).getTime() + 30_000).toISOString());
  });

  it("calls onDeliveryError on every failed delivery, not just the one that crosses the park ceiling (health surface's 'last error' bridge)", async () => {
    const row = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT, attempts: 0 });
    const { store } = fakePushInboxStore([row]);
    const documentIngest = fakeDocumentIngest({
      indexDocumentImpl: async () => {
        throw new Error("indexing exploded");
      },
    });
    const { deps, onDeliveryError } = makeDeps({ pushInboxStore: store, documentIngest, now: "2026-08-05T00:00:05.000Z" });

    await new DeliverPushEvents(deps).execute();

    expect(onDeliveryError).toHaveBeenCalledWith(TENANT_ID, CONTAINER_REF, expect.stringContaining("indexing exploded"), "2026-08-05T00:00:05.000Z");
  });

  it("parks a row once attempts crosses TRANSIENT_FAILURE_QUARANTINE_CEILING — onRowParked fires, the row is NOT deleted, and nextAttemptAt is the parked sentinel", async () => {
    const row = makePushInboxRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      event: UPSERT_EVENT,
      attempts: TRANSIENT_FAILURE_QUARANTINE_CEILING - 1,
    });
    const { store, rows, rescheduleCalls } = fakePushInboxStore([row]);
    const documentIngest = fakeDocumentIngest({
      indexDocumentImpl: async () => {
        throw new Error("still failing");
      },
    });
    const { deps, onRowParked } = makeDeps({ pushInboxStore: store, documentIngest });

    await new DeliverPushEvents(deps).execute();

    expect(onRowParked).toHaveBeenCalledWith(TENANT_ID, CONTAINER_REF, "failures_ceiling");
    expect(rows.has(row.id)).toBe(true); // parked, never deleted
    expect(rescheduleCalls).toHaveLength(1);
    expect(rescheduleCalls[0]?.attempts).toBe(TRANSIENT_FAILURE_QUARANTINE_CEILING);
    expect(rescheduleCalls[0]?.nextAttemptAt).toBe(PARKED_NEXT_ATTEMPT_AT);
  });

  it("never re-claims a parked row on a subsequent tick — claimDue's next_attempt_at filter excludes it going forward", async () => {
    const parkedRow = makePushInboxRow({
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      event: UPSERT_EVENT,
      attempts: TRANSIENT_FAILURE_QUARANTINE_CEILING,
      nextAttemptAt: PARKED_NEXT_ATTEMPT_AT,
      lastError: "already parked",
    });
    const { store } = fakePushInboxStore([parkedRow]);
    const documentIngest = fakeDocumentIngest();
    const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

    await new DeliverPushEvents(deps).execute();

    expect(documentIngest.indexDocumentCalls).toHaveLength(0);
  });

  it("skips a second concurrent drain of the SAME container while one is already in flight — the guard is per-(tenant, containerRef), not global (code-review finding — connectors/health WP7, revised)", async () => {
    const row = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT });
    const { store } = fakePushInboxStore([row]);
    const documentIngest = fakeDocumentIngest();
    const { deps } = makeDeps({ pushInboxStore: store, documentIngest });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);

    // Holds the first drainContainer call "in flight" (suspended awaiting
    // claimDue) so a second concurrent call for the SAME container can
    // observe it.
    let resolveClaim!: (rows: ReturnType<typeof makePushInboxRow>[]) => void;
    const claimPromise = new Promise<ReturnType<typeof makePushInboxRow>[]>((resolve) => {
      resolveClaim = resolve;
    });
    const originalClaimDue = store.claimDue;
    store.claimDue = vi.fn(() => claimPromise as ReturnType<typeof originalClaimDue>);

    const useCase = new DeliverPushEvents(deps);
    const first = useCase.drainContainer(TENANT_ID, CONTAINER_REF);
    const second = useCase.drainContainer(TENANT_ID, CONTAINER_REF);

    // The second call is a no-op skip — it must resolve immediately, without
    // waiting on the first call's still-pending claimDue.
    await second;
    expect(infoSpy).toHaveBeenCalledWith("connectors/runtime: container drain already in flight, skipping", {
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
    });
    expect(documentIngest.indexDocumentCalls).toHaveLength(0);

    resolveClaim([row]);
    await first;

    // Only the first call ever delivered anything — proves the second call
    // never started a second concurrent claimDue/delivery pass.
    expect(documentIngest.indexDocumentCalls).toHaveLength(1);
  });

  it("a drain of a DIFFERENT container is never blocked by another container's in-flight drain", async () => {
    const otherContainerRef = "44444444-4444-4444-4444-444444444444";
    const rowA = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT });
    const rowB = makePushInboxRow({ tenantId: TENANT_ID, containerRef: otherContainerRef, event: UPSERT_EVENT });
    const { store } = fakePushInboxStore([rowA, rowB]);
    const documentIngest = fakeDocumentIngest();
    const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

    // Only CONTAINER_REF's claim hangs — otherContainerRef's own claimDue
    // resolves normally through the real fake.
    let resolveClaim!: (rows: ReturnType<typeof makePushInboxRow>[]) => void;
    const claimPromise = new Promise<ReturnType<typeof makePushInboxRow>[]>((resolve) => {
      resolveClaim = resolve;
    });
    const originalClaimDue = store.claimDue;
    store.claimDue = vi.fn((tenantId: string, containerRef: string, asOf: Date) => {
      if (containerRef === CONTAINER_REF) return claimPromise as ReturnType<typeof originalClaimDue>;
      return originalClaimDue(tenantId, containerRef, asOf);
    });

    const useCase = new DeliverPushEvents(deps);
    const stuckDrain = useCase.drainContainer(TENANT_ID, CONTAINER_REF);

    // A concurrent drain of a DIFFERENT container completes normally —
    // never waits on CONTAINER_REF's own still-pending claim.
    await useCase.drainContainer(TENANT_ID, otherContainerRef);
    expect(documentIngest.indexDocumentCalls).toEqual([expect.objectContaining({ sourceID: `${otherContainerRef}:42` })]);

    resolveClaim([rowA]);
    await stuckDrain;
    expect(documentIngest.indexDocumentCalls).toHaveLength(2);
  });

  it("a completed drain releases the guard — a later call for the same container runs normally, not suppressed forever", async () => {
    const rowA = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT, receivedAt: "2026-08-01T00:00:00.000Z" });
    const { store } = fakePushInboxStore([rowA]);
    const documentIngest = fakeDocumentIngest();
    const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

    const useCase = new DeliverPushEvents(deps);
    await useCase.execute();
    expect(documentIngest.indexDocumentCalls).toHaveLength(1);

    // Enqueue a second row through the store's own public API (rule-testing
    // rule 4 — fakes only at ports, never reaching into the fake's internal
    // state) and prove a later, independent execute() call still runs
    // normally rather than being suppressed by a stale guard claim.
    await store.enqueue({ tenantId: TENANT_ID, source: "webhook", containerRef: CONTAINER_REF, event: UPSERT_EVENT });
    await useCase.execute();
    expect(documentIngest.indexDocumentCalls).toHaveLength(2);
  });

  it("logs (rather than rescheduling) when onDeliverySucceeded rejects after a successful delivery — never re-treats an already-delivered row as failed (code-review finding — connectors/health WP7)", async () => {
    const row = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT });
    const { store, rows, rescheduleCalls } = fakePushInboxStore([row]);
    const documentIngest = fakeDocumentIngest();
    const boom = new Error("bookkeeping write violated its never-reject contract");
    const onDeliverySucceeded = vi.fn(async () => {
      throw boom;
    });
    const { deps, onDeliveryError } = makeDeps({ pushInboxStore: store, documentIngest });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await new DeliverPushEvents({ ...deps, onDeliverySucceeded }).execute();

    expect(rows.has(row.id)).toBe(false); // still deleted — the delivery itself succeeded
    expect(rescheduleCalls).toHaveLength(0); // never rescheduled/parked an already-delivered row
    expect(onDeliveryError).not.toHaveBeenCalled(); // never mis-attributed as a delivery failure
    expect(errorSpy).toHaveBeenCalledWith("connectors/runtime: onDeliverySucceeded violated its never-reject contract after a successful delivery", {
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      error: boom,
    });
  });

  it("still reschedules/parks the row when onDeliveryError rejects — a broken bookkeeping callback never aborts the real retry/quarantine bookkeeping (code-review finding — connectors/health WP7)", async () => {
    const row = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT, attempts: 0 });
    const { store, rescheduleCalls } = fakePushInboxStore([row]);
    const documentIngest = fakeDocumentIngest({
      indexDocumentImpl: async () => {
        throw new Error("indexing exploded");
      },
    });
    const boom = new Error("bookkeeping write violated its never-reject contract");
    const onDeliveryError = vi.fn(async () => {
      throw boom;
    });
    const { deps } = makeDeps({ pushInboxStore: store, documentIngest, randomValue: 0.5 });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await new DeliverPushEvents({ ...deps, onDeliveryError }).execute();

    // The reschedule still happened — a rejecting onDeliveryError didn't
    // abort the real retry bookkeeping below it.
    expect(rescheduleCalls).toHaveLength(1);
    expect(rescheduleCalls[0]?.attempts).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith("connectors/runtime: onDeliveryError violated its never-reject contract", {
      tenantId: TENANT_ID,
      containerRef: CONTAINER_REF,
      error: boom,
    });
  });

  it("isolates one container's failure from another — a failing container's rows never abort the whole tick", async () => {
    const otherContainerRef = "33333333-3333-3333-3333-333333333333";
    const failingRow = makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event: UPSERT_EVENT });
    const okRow = makePushInboxRow({ tenantId: TENANT_ID, containerRef: otherContainerRef, event: UPSERT_EVENT });
    const { store, rows } = fakePushInboxStore([failingRow, okRow]);
    // claimDue itself throws for the failing container's ref — proves
    // DeliverPushEvents' per-container try/catch, not just per-row handling.
    const originalClaimDue = store.claimDue;
    store.claimDue = async (tenantId, containerRef, asOf) => {
      if (containerRef === CONTAINER_REF) throw new Error("boom");
      return originalClaimDue(tenantId, containerRef, asOf);
    };
    const documentIngest = fakeDocumentIngest();
    const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

    await new DeliverPushEvents(deps).execute();

    // The healthy container's row still got delivered despite the other
    // container's claimDue throwing.
    expect(rows.has(okRow.id)).toBe(false); // delivered + deleted
    expect(rows.has(failingRow.id)).toBe(true); // untouched (claimDue threw before delivery was ever attempted)
  });

  describe("last-writer-wins per source document (supersede)", () => {
    const up = (sourceId: string, content: string): SyncEvent => ({
      type: "upsert",
      document: { ...UPSERT_EVENT_DOCUMENT, sourceId, content },
    });
    const FUTURE = "2099-01-01T00:00:00.000Z";
    const mk = (event: SyncEvent, receivedAt: string, extra: Partial<Parameters<typeof makePushInboxRow>[0]> = {}) =>
      makePushInboxRow({ tenantId: TENANT_ID, containerRef: CONTAINER_REF, event, receivedAt, ...extra });

    it("an older failed row backing off never overwrites a newer row for the same document", async () => {
      const oldRow = mk(up("x", "e0"), "2026-08-01T00:00:00.000Z", { attempts: 1, nextAttemptAt: FUTURE, lastError: "boom" });
      const newRow = mk(up("x", "e1"), "2026-08-02T00:00:00.000Z");
      const { store, rows } = fakePushInboxStore([oldRow, newRow]);
      const documentIngest = fakeDocumentIngest();
      const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

      await new DeliverPushEvents(deps).execute();

      expect(documentIngest.indexDocumentCalls.map((c) => c.content)).toEqual(["e1"]);
      expect(rows.size).toBe(0); // old row compacted away, never applied, never retried
    });

    it("a newer delete supersedes an older upsert of the same document (and the upsert is never applied)", async () => {
      const oldRow = mk(up("x", "e0"), "2026-08-01T00:00:00.000Z", { attempts: 2, nextAttemptAt: FUTURE });
      const newRow = mk({ type: "delete", sourceId: "x" }, "2026-08-02T00:00:00.000Z");
      const { store, rows } = fakePushInboxStore([oldRow, newRow]);
      const documentIngest = fakeDocumentIngest();
      const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

      await new DeliverPushEvents(deps).execute();

      expect(documentIngest.indexDocumentCalls).toHaveLength(0);
      expect(documentIngest.deleteDocumentCalls).toHaveLength(1);
      expect(rows.size).toBe(0);
    });

    it("both rows due in one batch: only the newest is delivered", async () => {
      const a = mk(up("x", "e0"), "2026-08-01T00:00:00.000Z");
      const b = mk(up("x", "e1"), "2026-08-02T00:00:00.000Z");
      const { store, rows } = fakePushInboxStore([a, b]);
      const documentIngest = fakeDocumentIngest();
      const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

      await new DeliverPushEvents(deps).execute();

      expect(documentIngest.indexDocumentCalls.map((c) => c.content)).toEqual(["e1"]);
      expect(rows.size).toBe(0);
    });

    it("a poisoned document does not block another document, and is not touched when no newer event exists", async () => {
      const bad = mk(up("bad", "b0"), "2026-08-01T00:00:00.000Z");
      const good = mk(up("good", "g0"), "2026-08-02T00:00:00.000Z");
      const { store, rows } = fakePushInboxStore([bad, good]);
      const documentIngest = fakeDocumentIngest({
        indexDocumentImpl: async (input) => {
          if (input.sourceID.endsWith(":bad")) throw new Error("poison");
          return { documentId: input.sourceID, chunksIndexed: 1 };
        },
      });
      const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

      await new DeliverPushEvents(deps).execute();

      expect(rows.has(good.id)).toBe(false);
      expect(rows.get(bad.id)?.attempts).toBe(1); // rescheduled, still retriable
    });

    it("a newer event enqueued while the older is parked drops the parked row", async () => {
      const parked = mk(up("x", "e0"), "2026-08-01T00:00:00.000Z", {
        attempts: TRANSIENT_FAILURE_QUARANTINE_CEILING,
        nextAttemptAt: PARKED_NEXT_ATTEMPT_AT,
        lastError: "boom",
      });
      const newRow = mk(up("x", "e1"), "2026-08-02T00:00:00.000Z");
      const { store, rows } = fakePushInboxStore([parked, newRow]);
      const documentIngest = fakeDocumentIngest();
      const { deps } = makeDeps({ pushInboxStore: store, documentIngest });

      await new DeliverPushEvents(deps).execute();

      expect(documentIngest.indexDocumentCalls.map((c) => c.content)).toEqual(["e1"]);
      expect(rows.size).toBe(0);
      expect(await store.countParked(TENANT_ID, CONTAINER_REF)).toBe(0);
    });

    it("never removes another document's, container's or tenant's older rows", async () => {
      const otherDoc = mk(up("y", "y0"), "2026-08-01T00:00:00.000Z", { nextAttemptAt: FUTURE });
      const otherContainer = makePushInboxRow({
        tenantId: TENANT_ID,
        containerRef: "other-container",
        event: up("x", "o0"),
        receivedAt: "2026-08-01T00:00:00.000Z",
        nextAttemptAt: FUTURE,
      });
      const otherTenant = makePushInboxRow({
        tenantId: "99999999-9999-9999-9999-999999999999",
        containerRef: CONTAINER_REF,
        event: up("x", "t0"),
        receivedAt: "2026-08-01T00:00:00.000Z",
        nextAttemptAt: FUTURE,
      });
      const newRow = mk(up("x", "e1"), "2026-08-02T00:00:00.000Z");
      const { store, rows } = fakePushInboxStore([otherDoc, otherContainer, otherTenant, newRow]);
      const { deps } = makeDeps({ pushInboxStore: store });

      await new DeliverPushEvents(deps).execute();

      expect([...rows.keys()].sort()).toEqual([otherDoc.id, otherContainer.id, otherTenant.id].sort());
    });
  });
});
