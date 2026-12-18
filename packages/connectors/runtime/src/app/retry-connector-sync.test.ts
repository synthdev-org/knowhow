// Unit tests for RetryConnectorSync (docs/specs/spec-connector-health.md
// Decision 3; plan-deliver-connector-health.md WP5/Assumption A7/A8).
// Uses the same fake-connector-double technique sync-container.test.ts's own
// suite establishes, extended with a manually-held deferred promise so this
// file's own tests can prove the "ack without waiting for the sync's actual
// outcome" contract deterministically (rule-testing.md rule 6 — no
// sleep-based waits; the test, not real I/O, controls exactly when the
// "background" work settles).

import { StaticConnectorInstanceSource } from "../domain/connector-instance-source.js";
import { describe, expect, it, vi } from "vitest";

import type { Connector, ConnectorDescriptor, FetchRequest, FetchResponse } from "../domain/spi.js";
import { ConnectorContainerNotFoundError } from "../domain/errors.js";
import { RetryConnectorSync } from "./retry-connector-sync.js";
import { fakeDocumentIngest, fakeSyncStateStore, fakeTenantResolver, fixedClock, fixedRandomSource } from "./test-support.js";
import type { ConnectorInstanceConfig } from "./types.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_TENANT_ID = "22222222-2222-2222-2222-222222222222";
const CONNECTOR_INSTANCE = "acme-confluence";
const CONTAINER_KEY = "ARCH";
const SOURCE = "confluence";
const DESCRIPTOR: ConnectorDescriptor = {
  source: SOURCE,
  supportsIncremental: true,
  supportsDeletionEvents: false,
  containerNoun: "space",
};

function instances(): ConnectorInstanceConfig[] {
  return [
    {
      connectorInstance: CONNECTOR_INSTANCE,
      tenantId: TENANT_ID,
      source: SOURCE,
      defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containers: [
        { containerKey: CONTAINER_KEY, syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ],
    },
  ];
}

/** A deferred promise this test holds and settles explicitly — the
 *  "background" connector call never resolves on its own. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A `Connector` whose `fetchChanges` returns a test-held deferred promise —
 *  `calls` records every invocation so a test can prove a duplicate/no-op
 *  request never triggers a second real fetch. */
function deferredConnector() {
  const { promise, resolve, reject } = deferred<FetchResponse>();
  let calls = 0;
  const connector: Connector = {
    descriptor: DESCRIPTOR,
    fetchChanges: async (_req: FetchRequest) => {
      calls += 1;
      return promise;
    },
    fetchAll: async () => {
      throw new Error("deferredConnector: fetchAll must not be called by an incremental retry");
    },
  };
  return { connector, resolve, reject, callCount: () => calls };
}

/** Deterministically flushes the microtask queue (rule-testing rule 6 — no
 *  sleep-based waits; `setImmediate` is a macrotask, guaranteed by Node to
 *  run only after every currently-queued microtask, including chained
 *  `.catch()`/`.finally()` continuations, has already drained). Used only in
 *  the guard-cleanup-on-failure case below, where the production code
 *  deliberately exposes no other hook to observe the background promise's
 *  `.finally()` having run. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("RetryConnectorSync.execute", () => {
  it("acknowledges immediately with {status: 'requested'} without waiting for the sync to complete", async () => {
    const { connector, resolve } = deferredConnector();
    const { store, upsertCalls } = fakeSyncStateStore();
    const documentIngest = fakeDocumentIngest();

    // Held explicitly by this test (rule-testing rule 6 — no polling at unit
    // level): resolves once the background execution's own page-success
    // write actually happens, so the test can `await` it deterministically
    // instead of guessing a tick count or polling.
    const upsertSettled = deferred<void>();
    const originalUpsert = store.upsert;
    store.upsert = vi.fn(async (write) => {
      await originalUpsert(write);
      upsertSettled.resolve();
    });

    const useCase = new RetryConnectorSync({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instances()),
      clock: fixedClock("2026-08-08T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const result = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);

    // The ack resolved even though the connector's own fetch is still
    // pending — proof the caller was never made to wait on it.
    expect(result).toEqual({ status: "requested" });
    expect(upsertCalls).toEqual([]);

    // Now let the "background" work actually finish, and prove it really
    // did run (through the real SyncContainer path, persisting state).
    resolve({ events: [], cursor: "c1", hasMore: false });
    await upsertSettled.promise;
    expect(upsertCalls[0]).toMatchObject({ tenantId: TENANT_ID, connectorInstance: CONNECTOR_INSTANCE, containerKey: CONTAINER_KEY });
  });

  it("a request for a key already in progress is a safe no-op — same ack, no second connector call, distinct log line", async () => {
    const { connector, callCount } = deferredConnector();
    const { store } = fakeSyncStateStore();
    const documentIngest = fakeDocumentIngest();
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);

    const useCase = new RetryConnectorSync({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instances()),
      clock: fixedClock("2026-08-08T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const first = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);
    const second = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);

    expect(first).toEqual({ status: "requested" });
    expect(second).toEqual({ status: "requested" });
    // Let the background execution actually reach the connector call (a few
    // real microtask hops deep — assertTenantUsable, then
    // SyncStateStore.get — before this deterministically-flushed assertion,
    // per this file's own flushMicrotasks doc comment) and prove only ONE
    // real connector call ever happened — the duplicate never started a
    // second execution.
    await flushMicrotasks();
    expect(callCount()).toBe(1);
    expect(infoSpy).toHaveBeenCalledWith("accounts: connector action already in progress", {
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      action: "retry",
    });
  });

  it("releases the in-progress guard when the underlying execute() rejects — a second call for the same key runs a fresh execution immediately after", async () => {
    const { connector, reject, callCount } = deferredConnector();
    const { store } = fakeSyncStateStore();
    const documentIngest = fakeDocumentIngest();
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const useCase = new RetryConnectorSync({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instances()),
      clock: fixedClock("2026-08-08T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);
    // Let the background execution actually reach the connector call before
    // asserting it happened (see this file's own flushMicrotasks doc
    // comment).
    await flushMicrotasks();
    expect(callCount()).toBe(1);

    // A non-ConnectorError thrown by the connector propagates out of
    // SyncContainer.execute() as a rejection (sync-container.ts: only
    // ConnectorError is caught and handled; anything else rethrows) — this
    // is the "hang/failure not modeled by ConnectorError" case the guard's
    // `finally` must still recover from.
    reject(new Error("boom — connector blew up"));
    await flushMicrotasks();

    // The guard was released on failure (finally-based, per Assumption
    // A7) — a second call for the SAME key is treated as a fresh request,
    // not a suppressed duplicate, proven by a second real connector call.
    const second = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);
    expect(second).toEqual({ status: "requested" });
    await flushMicrotasks();
    expect(callCount()).toBe(2);
  });

  it("logs the background failure distinctly once the underlying execute() rejects", async () => {
    const { connector, reject } = deferredConnector();
    const { store } = fakeSyncStateStore();
    const documentIngest = fakeDocumentIngest();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const useCase = new RetryConnectorSync({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instances()),
      clock: fixedClock("2026-08-08T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);
    const boom = new Error("boom — connector blew up");
    reject(boom);
    await flushMicrotasks();

    expect(errorSpy).toHaveBeenCalledWith("connectors/runtime: background sync failed after ack", {
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      error: boom,
    });
  });

  it("self-heals a stuck guard once its claim goes stale — a hung underlying execute() no longer wedges the key forever", async () => {
    // A connector fetch that never settles (no timeout anywhere in the real
    // fetch stack — the failure mode SingleFlightGuard's stale-claim
    // deadline exists for) — `resolve`/`reject` are deliberately never
    // called in this test.
    const { connector, callCount } = deferredConnector();
    const { store } = fakeSyncStateStore();
    const documentIngest = fakeDocumentIngest();

    let now = new Date("2026-08-08T00:00:00.000Z");
    const useCase = new RetryConnectorSync({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instances()),
      clock: { now: () => now },
      randomSource: fixedRandomSource(),
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);
    await flushMicrotasks();
    expect(callCount()).toBe(1);

    // Still within the default 10-minute stale window — duplicate is
    // suppressed as normal.
    now = new Date("2026-08-08T00:05:00.000Z");
    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);
    await flushMicrotasks();
    expect(callCount()).toBe(1);

    // Past the stale window, with the first call's execute() STILL never
    // having settled — a fresh call must run a fresh execution rather than
    // being suppressed forever.
    now = new Date("2026-08-08T00:11:00.000Z");
    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);
    await flushMicrotasks();
    expect(callCount()).toBe(2);
  });

  it("rejects synchronously (before starting any background work) for a container not configured for the calling tenant", async () => {
    const { connector, callCount } = deferredConnector();
    const { store } = fakeSyncStateStore();
    const documentIngest = fakeDocumentIngest();

    const useCase = new RetryConnectorSync({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instances()), // configured only for TENANT_ID
      clock: fixedClock("2026-08-08T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(useCase.execute(OTHER_TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY)).rejects.toBeInstanceOf(ConnectorContainerNotFoundError);
    expect(callCount()).toBe(0);
  });

  it("rejects synchronously for an unconfigured containerKey", async () => {
    const { connector } = deferredConnector();
    const { store } = fakeSyncStateStore();
    const documentIngest = fakeDocumentIngest();

    const useCase = new RetryConnectorSync({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instances()),
      clock: fixedClock("2026-08-08T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, "NO-SUCH-CONTAINER")).rejects.toBeInstanceOf(ConnectorContainerNotFoundError);
  });
});
