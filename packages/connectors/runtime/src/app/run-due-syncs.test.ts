// Unit tests for RunDueSyncs (docs/plans/plan-phase-3.md "Scheduling — two
// independently-evaluated cadences"). Faked SyncStateStore/TenantResolver/
// indexing ports; a hand-rolled per-container Connector (see
// whole-source-sweep.test.ts's note on why FakeConnector alone can't
// distinguish two containers both starting from `cursor: null`).

import { StaticConnectorInstanceSource } from "../domain/connector-instance-source.js";
import type { DocumentIngest } from "@knowhow/indexing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContainerRemovedMidRunError } from "./sync-container.js";

import { ConnectorError } from "../domain/connector-error.js";
import type { Connector, ConnectorDescriptor, FetchRequest, FetchResponse } from "../domain/spi.js";
import { RunDueSyncs } from "./run-due-syncs.js";
import { fakeDocumentIngest, fakeSyncStateStore, fakeTenantResolver, fixedClock, fixedRandomSource, makeSyncState } from "./test-support.js";
import type { ConnectorInstanceConfig } from "./types.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const CONNECTOR_INSTANCE = "acme-confluence";
const SOURCE = "confluence";
const DESCRIPTOR: ConnectorDescriptor = {
  source: SOURCE,
  supportsIncremental: true,
  supportsDeletionEvents: false,
  containerNoun: "space",
};

function perContainerConnector(
  handlers: Record<string, () => Promise<FetchResponse>>,
): Connector & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    descriptor: DESCRIPTOR,
    fetchChanges: async (req: FetchRequest) => {
      calls.push(req.containerKey);
      const handler = handlers[req.containerKey];
      if (!handler) throw new Error(`no scripted fetchChanges for "${req.containerKey}"`);
      return handler();
    },
    fetchAll: async (req: FetchRequest) => {
      calls.push(req.containerKey);
      const handler = handlers[req.containerKey];
      if (!handler) throw new Error(`no scripted fetchAll for "${req.containerKey}"`);
      return handler();
    },
  };
}

/** Like `perContainerConnector`, but records `fetchAll` and `fetchChanges`
 *  invocations separately — needed to distinguish "full" (fetchAll) vs
 *  "incremental" (fetchChanges) mode selection, which `perContainerConnector`
 *  alone can't (it scripts both methods identically). */
function methodAwareConnector(
  handlers: Record<string, () => Promise<FetchResponse>>,
): Connector & { fetchAllCalls: string[]; fetchChangesCalls: string[] } {
  const fetchAllCalls: string[] = [];
  const fetchChangesCalls: string[] = [];
  return {
    fetchAllCalls,
    fetchChangesCalls,
    descriptor: DESCRIPTOR,
    fetchChanges: async (req: FetchRequest) => {
      fetchChangesCalls.push(req.containerKey);
      const handler = handlers[req.containerKey];
      if (!handler) throw new Error(`no scripted fetchChanges for "${req.containerKey}"`);
      return handler();
    },
    fetchAll: async (req: FetchRequest) => {
      fetchAllCalls.push(req.containerKey);
      const handler = handlers[req.containerKey];
      if (!handler) throw new Error(`no scripted fetchAll for "${req.containerKey}"`);
      return handler();
    },
  };
}

function instancesWith(containers: ConnectorInstanceConfig["containers"]): ConnectorInstanceConfig[] {
  return [
    {
      connectorInstance: CONNECTOR_INSTANCE,
      tenantId: TENANT_ID,
      source: SOURCE,
      defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containers,
    },
  ];
}

describe("RunDueSyncs — per-container fetch cadence", () => {
  it("syncs a never-synced container (first sync) and skips one whose sync_interval hasn't elapsed", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "c1", hasMore: false }),
      PRICING: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });

    // ARCH: no lastIncrementalAt yet (first sync -> due for FETCH), but a
    // recent lastSweepAt so the SWEEP cadence (evaluated independently,
    // over the whole source) doesn't also fire and confound this test's
    // fetch-cadence-only assertion.
    const archState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: null,
      lastIncrementalAt: null,
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const priceState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "PRICING",
      cursor: "existing-cursor",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const { store } = fakeSyncStateStore([archState, priceState]);

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        { containerKey: "PRICING", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      // Same instant as both containers' lastIncrementalAt/lastSweepAt ->
      // elapsed 0 < either interval -> neither cadence is due except ARCH's
      // fetch cadence (first sync, cursor still null).
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(connector.calls).toEqual(["ARCH"]);
    expect(connector.calls).not.toContain("PRICING");
  });

  it("never schedules a quarantined container", async () => {
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new Error("must never be called — ARCH is quarantined");
      },
    });
    const quarantinedState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      quarantined: true,
    });
    const { store } = fakeSyncStateStore([quarantinedState]);

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(connector.calls).toEqual([]);
  });

  it("isolates one due container's failure — a sibling due container still syncs in the same tick", async () => {
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new Error("boom — ARCH's connector is broken");
      },
      PRICING: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });
    const { store } = fakeSyncStateStore();

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        { containerKey: "PRICING", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(runDueSyncs.execute()).resolves.toBeUndefined();

    expect(connector.calls).toEqual(expect.arrayContaining(["ARCH", "PRICING"]));
  });

  it("isolates one INSTANCE's listByInstance failure — a sibling instance's due container still syncs in the same tick", async () => {
    // Regression test for a production incident (dogfood, 2026-09-25): a
    // stale connector instance still configured against a tenant that no
    // longer exists made `listByInstance` throw "cannot access connector
    // sync state: tenant ... is not_found" (`tenant-scoped.ts`) EVERY tick,
    // uncaught, on the outer `Promise.all(this.deps.instances.map(...))` —
    // there was no per-instance try/catch, only the per-container one inside
    // `runContainerFetchIfDue`. That rejection propagated out of
    // `runDuePerContainerFetches`, which released the scheduler's
    // `tickInFlight` guard (`interval-scheduler.ts`) as soon as it settled —
    // long before the OTHER, healthy instance's still-in-flight first sync
    // had a chance to persist a cursor — so the next tick (60s later)
    // relaunched a fully redundant fetch for that same still-in-progress
    // container, forever, as long as the broken instance kept failing.
    const brokenInstance: ConnectorInstanceConfig = {
      connectorInstance: "broken-instance",
      tenantId: "99999999-9999-9999-9999-999999999999",
      source: "broken-source",
      defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containers: [
        { containerKey: "IRRELEVANT", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ],
    };
    const healthyInstance = instancesWith([
      { containerKey: "PRICING", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
    ])[0];

    const connector = perContainerConnector({
      PRICING: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });
    const { store } = fakeSyncStateStore();
    const originalListByInstance = store.listByInstance;
    store.listByInstance = vi.fn(async (tenantId: string, connectorInstance: string) => {
      if (connectorInstance === brokenInstance.connectorInstance) {
        throw new Error(`cannot access connector sync state: tenant "${tenantId}" is not_found`);
      }
      return originalListByInstance(tenantId, connectorInstance);
    });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource([brokenInstance, healthyInstance]),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    // Must resolve, not reject — the broken instance's failure is isolated
    // and logged, never left to reject the whole tick.
    await expect(runDueSyncs.execute()).resolves.toBeUndefined();

    // The healthy instance's due container still ran in the same tick (once
    // from the fetch pass, and again from the sweep pass — PRICING has never
    // synced or been swept, so both cadences fire).
    expect(connector.calls).toContain("PRICING");
  });

  it("treats a null cursor as due for a FULL fetch even when the sync interval hasn't elapsed since the last incremental attempt", async () => {
    const connector = methodAwareConnector({
      ARCH: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });
    // cursor: null means "never actually completed a sync" (first sync) even
    // though lastIncrementalAt is set to the exact current instant (elapsed
    // 0ms, nowhere near due by the interval alone) — cursor-null must win.
    const state = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: null,
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:00:00.000Z", // recent -> isolates this assertion to the fetch cadence
    });
    const { store } = fakeSyncStateStore([state]);

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(connector.fetchAllCalls).toEqual(["ARCH"]);
    expect(connector.fetchChangesCalls).toEqual([]);
  });

  it("keeps a container's mode 'full' on the NEXT tick after its very first sync was interrupted mid-enumeration by a ConnectorError — regression for the isFirstSync/cursor-corruption bug (sync-state-transition.ts's survivingCursor)", async () => {
    // Page 1 succeeds (persisting a non-null runCursor mid-enumeration),
    // THEN page 2 throws — the exact shape that used to leak a non-null
    // cursor into isFirstSync's check.
    let fetchAllCallCount = 0;
    const connector = methodAwareConnector({
      ARCH: async () => {
        fetchAllCallCount += 1;
        if (fetchAllCallCount === 1) return { events: [], cursor: "page-1-cursor", hasMore: true };
        throw new ConnectorError("transient", "boom mid-enumeration");
      },
    });
    // No prior row at all — a genuine first-ever sync.
    const { store } = fakeSyncStateStore();

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    // Tick 1: page 1 of the first sync succeeds, page 2 throws.
    await runDueSyncs.execute();
    expect(connector.fetchAllCalls).toEqual(["ARCH", "ARCH"]);
    expect(connector.fetchChangesCalls).toEqual([]);
    const afterTick1 = await store.get(TENANT_ID, CONNECTOR_INSTANCE, "ARCH");
    // The container never completed a full sync — cursor stays null and
    // lastIncrementalAt is never stamped, no matter how far fetchAll got
    // before failing.
    expect(afterTick1?.cursor).toBeNull();
    expect(afterTick1?.lastIncrementalAt).toBeNull();

    // Tick 2, after the base backoff has elapsed: RunDueSyncs must still
    // treat this container as a first sync (isFirstSync from cursor ===
    // null) and call fetchAll again — NOT flip to fetchChanges as if the
    // interrupted run's mid-enumeration cursor were a real watermark.
    const runDueSyncsTick2 = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:01:00.000Z"),
      randomSource: fixedRandomSource(),
    });
    await runDueSyncsTick2.execute();

    expect(connector.fetchAllCalls).toEqual(["ARCH", "ARCH", "ARCH"]);
    expect(connector.fetchChangesCalls).toEqual([]);
  });

  it("a plain Error on page 2 of a first sync leaves cursor null, so the next tick re-runs fetchAll from a null cursor (never fetchChanges)", async () => {
    const requests: Array<{ method: string; cursor: string | null }> = [];
    let n = 0;
    const connector: Connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async (req: FetchRequest) => {
        requests.push({ method: "fetchChanges", cursor: req.cursor });
        return { events: [], cursor: "wm:1", hasMore: false };
      },
      fetchAll: async (req: FetchRequest) => {
        requests.push({ method: "fetchAll", cursor: req.cursor });
        n += 1;
        if (n === 1) return { events: [], cursor: "off:1", hasMore: true };
        // Call 3 is the same tick's sweep pass (a never-swept container is sweep-due), also failing.
        if (n === 2 || n === 3) throw new Error("not a ConnectorError");
        return { events: [], cursor: "wm:1", hasMore: false };
      },
    };
    const { store } = fakeSyncStateStore();
    const container = { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} };
    const tickAt = (iso: string) =>
      new RunDueSyncs({
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore: store,
        documentIngest: fakeDocumentIngest(),
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(instancesWith([container])),
        clock: fixedClock(iso),
        randomSource: fixedRandomSource(),
      }).execute();

    await tickAt("2026-07-24T00:00:00.000Z");
    expect((await store.get(TENANT_ID, CONNECTOR_INSTANCE, "ARCH"))?.cursor).toBeNull();

    await tickAt("2026-07-24T01:00:00.000Z");
    expect(requests.every((r) => r.method === "fetchAll")).toBe(true);
    expect(requests.slice(3).map((r) => r.cursor)).not.toHaveLength(0);
    expect(requests[3]?.cursor).toBeNull(); // the next tick starts a fresh full run
  });

  it("a sweep that fails mid-way on an established container leaves the incremental watermark intact", async () => {
    let n = 0;
    const connector: Connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async () => ({ events: [], cursor: "wm:3", hasMore: false }),
      fetchAll: async () => {
        n += 1;
        if (n === 1) return { events: [], cursor: "off:2", hasMore: true };
        throw new Error("not a ConnectorError");
      },
    };
    const { store } = fakeSyncStateStore([
      makeSyncState({
        tenantId: TENANT_ID,
        connectorInstance: CONNECTOR_INSTANCE,
        containerKey: "ARCH",
        cursor: "wm:3",
        lastIncrementalAt: "2026-07-24T00:00:00.000Z",
        lastSweepAt: null,
      }),
    ]);
    await new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest({ listDocumentRefsResult: [] }),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    }).execute();

    expect(n).toBe(2); // the sweep did run and fail on page 2
    expect((await store.get(TENANT_ID, CONNECTOR_INSTANCE, "ARCH"))?.cursor).toBe("wm:3");
  });

  it("schedules an INCREMENTAL (not full) fetch exactly when elapsed time equals the sync interval, and stamps lastIncrementalAt with the current time", async () => {
    const connector = methodAwareConnector({
      ARCH: async () => ({ events: [], cursor: "existing-cursor", hasMore: false }),
    });
    const state = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "existing-cursor",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:15:00.000Z", // recent -> isolates this assertion to the fetch cadence
    });
    const { store } = fakeSyncStateStore([state]);

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      // Exactly 900_000ms (the syncIntervalMs) after lastIncrementalAt ->
      // elapsed === syncIntervalMs, the >= boundary itself.
      clock: fixedClock("2026-07-24T00:15:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(connector.fetchChangesCalls).toEqual(["ARCH"]);
    expect(connector.fetchAllCalls).toEqual([]);
    const persisted = await store.get(TENANT_ID, CONNECTOR_INSTANCE, "ARCH");
    expect(persisted?.lastIncrementalAt).toBe("2026-07-24T00:15:00.000Z");
  });

  it("skips a container with a future nextAttemptAt even though syncIntervalMs has elapsed", async () => {
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new Error("must never be called — ARCH's backoff hasn't elapsed yet");
      },
    });
    const state = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "existing-cursor",
      // Well past syncIntervalMs on its own...
      lastIncrementalAt: "2026-01-01T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:00:00.000Z", // recent -> isolates this assertion to the fetch cadence
      // ...but a pending backoff delay hasn't elapsed yet.
      nextAttemptAt: "2026-07-24T00:05:00.000Z",
    });
    const { store } = fakeSyncStateStore([state]);

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(connector.calls).toEqual([]);
  });

  it("resumes a container once its nextAttemptAt has passed, even though it was skipped on an earlier tick", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "c2", hasMore: false }),
    });
    const state = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "existing-cursor",
      lastIncrementalAt: "2026-01-01T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:05:00.000Z",
      nextAttemptAt: "2026-07-24T00:05:00.000Z",
    });
    const { store } = fakeSyncStateStore([state]);

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      // Exactly at nextAttemptAt -> no longer in the future -> due again.
      clock: fixedClock("2026-07-24T00:05:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(connector.calls).toEqual(["ARCH"]);
  });

  it("does not let one still-running container's sync block a due sibling container in the same instance from starting", async () => {
    // Regression test for a production incident: a `code` connector instance
    // configured [ARCH, PRICING] (both due) never synced PRICING again once
    // ARCH's sync started taking a very long time (a huge first-ever
    // `fetchAll`) — the old sequential `for`-loop awaited ARCH to completion
    // before even looking at PRICING, so PRICING silently stopped advancing
    // with zero recorded failures (nothing ever threw; PRICING just never
    // got its turn). This proves the fix: PRICING's `fetchChanges` is called
    // — i.e. it started — while ARCH's is still unresolved, not queued
    // behind it.
    let resolveArch!: () => void;
    const archStarted = new Promise<void>((resolve) => {
      resolveArch = resolve;
    });
    let archResolved = false;

    const connector: Connector & { calls: string[] } = {
      calls: [],
      descriptor: DESCRIPTOR,
      fetchChanges: async (req: FetchRequest) => {
        connector.calls.push(req.containerKey);
        if (req.containerKey === "ARCH") {
          // Never resolves until the test explicitly lets it, simulating a
          // still-running long sync — mirrors the reported production
          // symptom exactly (rule-testing rule 6: deterministic
          // synchronization via an injected promise, never a sleep/timer).
          await archStarted;
          archResolved = true;
        }
        return { events: [], cursor: "c1", hasMore: false };
      },
      fetchAll: async () => {
        throw new Error("fetchAll must not be called — both containers already have a cursor");
      },
    };

    const archState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "existing-cursor",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const priceState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "PRICING",
      cursor: "existing-cursor",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const { store } = fakeSyncStateStore([archState, priceState]);

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        // ARCH declared FIRST — the old sequential loop would await it
        // before ever reaching PRICING.
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        { containerKey: "PRICING", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      // Both containers' sync_interval has elapsed -> both due.
      clock: fixedClock("2026-07-24T01:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const executePromise = runDueSyncs.execute();

    // Flush pending microtasks so every synchronously-startable container
    // (PRICING) gets a chance to run, without waiting on ARCH's still-
    // pending fetchChanges. Each hop on the way to `fetchChanges`
    // (listByInstance -> assertTenantUsable's tenantResolver.resolve ->
    // syncStateStore.get) is its own already-resolved promise, so draining
    // enough microtask ticks (rather than a real timer/sleep — rule-testing
    // rule 6) is deterministic, not time-dependent.
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }

    expect(connector.calls).toContain("PRICING");
    expect(archResolved).toBe(false); // ARCH is still in flight, not starving PRICING

    resolveArch();
    await executePromise;

    expect(archResolved).toBe(true);
    expect(connector.calls).toEqual(expect.arrayContaining(["ARCH", "PRICING"]));
  });
});

describe("RunDueSyncs — batched sync-state reads (one listByInstance per pass, not N gets)", () => {
  it("reads each instance's states with listByInstance in both scan passes and never issues per-container gets on an idle tick", async () => {
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new Error("must never be called — nothing is due this tick");
      },
      PRICING: async () => {
        throw new Error("must never be called — nothing is due this tick");
      },
    });
    const recentlySyncedAndSwept = (containerKey: string) =>
      makeSyncState({
        tenantId: TENANT_ID,
        connectorInstance: CONNECTOR_INSTANCE,
        containerKey,
        cursor: "c1",
        lastIncrementalAt: "2026-07-24T00:00:00.000Z",
        lastSweepAt: "2026-07-24T00:00:00.000Z",
      });
    const { store } = fakeSyncStateStore([recentlySyncedAndSwept("ARCH"), recentlySyncedAndSwept("PRICING")]);

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        { containerKey: "PRICING", syncIntervalMs: 900_000, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    // The batched read IS the contract under test here (rule-testing rule
    // 2's carve-out): each scan pass must take ONE listByInstance per
    // (tenant, instance) — fetch pass + sweep pass = 2 for one instance —
    // and never fall back to per-container gets (each of which is a full
    // tenant-scoped transaction in the real adapter).
    expect(store.listByInstance).toHaveBeenCalledTimes(2);
    expect(store.get).not.toHaveBeenCalled();
  });

  it("evaluates sweep due-ness against POST-fetch-pass state: a backoff set by this same tick's fetch keeps the sweep from firing (per-pass freshness, not a whole-tick snapshot)", async () => {
    const connector = methodAwareConnector({
      ARCH: async () => {
        throw new ConnectorError("transient", "boom during this tick's fetch");
      },
    });
    // Fetch-due (stale lastIncrementalAt) AND sweep-due-looking (stale
    // lastSweepAt) at tick start, with no pending backoff. The fetch pass
    // runs first and its ConnectorError persists a FUTURE nextAttemptAt —
    // the sweep-due evaluation must re-read and see that fresh backoff
    // (excluding ARCH from driving sweep due-ness), not reuse the
    // pre-fetch snapshot under which ARCH would look sweep-due and trigger
    // a full fetchAll.
    const state = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "existing-cursor",
      lastIncrementalAt: "2026-01-01T00:00:00.000Z",
      lastSweepAt: "2026-01-01T00:00:00.000Z",
    });
    const { store } = fakeSyncStateStore([state]);
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    // The fetch pass ran (and failed, scheduling a backoff)...
    expect(connector.fetchChangesCalls).toEqual(["ARCH"]);
    // ...and the sweep pass saw that fresh backoff: no sweep fetchAll, no
    // sweep diff.
    expect(connector.fetchAllCalls).toEqual([]);
    expect(documentIngest.listDocumentRefs).not.toHaveBeenCalled();
    // The batching never displaced SyncContainer's own execution-time
    // priorState read: exactly one get, issued by the fetch's execute run.
    expect(store.get).toHaveBeenCalledTimes(1);
  });
});

describe("RunDueSyncs — per-source sweep cadence", () => {
  it("runs the whole-source sweep when no contributing container has ever been swept, even if per-container fetch isn't due", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "existing-cursor", hasMore: false }),
    });
    const neverSweptButRecentlyFetched = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "existing-cursor",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z", // not due for a fetch...
      lastSweepAt: null, // ...but never swept
    });
    const { store } = fakeSyncStateStore([neverSweptButRecentlyFetched]);
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        // sync_interval is huge so the fetch cadence is NOT due; only the
        // sweep cadence should fire.
        { containerKey: "ARCH", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    // listDocumentRefs is only called by the sweep path — its invocation
    // is the observable proof the sweep ran (the interaction IS the
    // contract here: rule-testing rule 2's carve-out).
    expect(documentIngest.listDocumentRefs).toHaveBeenCalledWith(TENANT_ID, SOURCE);
    // Regression: runWholeSourceSweep must reuse the sweep pass's own
    // stateByRef (already fetched to decide isDue) instead of re-reading it.
    // Exactly 2 listByInstance calls for the whole tick — one from the
    // per-container fetch pass's own batched read, one from the sweep
    // pass's isDue read — NOT 3, which is what a third, fully redundant
    // read inside runWholeSourceSweep itself would produce.
    expect(store.listByInstance).toHaveBeenCalledTimes(2);
  });

  it("isolates one (tenant, source)'s readStatesByRef failure — a sibling source's due sweep still runs in the same tick", async () => {
    // Same production incident as the fetch-pass regression test above, but
    // for the sweep pass: `readStatesByRef` (`sync-state-scan.ts`) calls the
    // identical `listByInstance` port method, and was previously called
    // OUTSIDE the per-`(tenant, source)` try/catch (which wrapped only
    // `runWholeSourceSweep`) — so a broken source's `listByInstance` failure
    // rejected the whole `Promise.all(uniqueSourceTenantPairs(...).map(...))`
    // and would have starved every other source's sweep this tick.
    const brokenInstance: ConnectorInstanceConfig = {
      connectorInstance: "broken-instance",
      tenantId: "99999999-9999-9999-9999-999999999999",
      source: "broken-source",
      defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containers: [
        { containerKey: "IRRELEVANT", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ],
    };
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "existing-cursor", hasMore: false }),
    });
    const neverSweptButRecentlyFetched = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "existing-cursor",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z", // not due for a fetch...
      lastSweepAt: null, // ...but never swept -> sweep due
    });
    const { store } = fakeSyncStateStore([neverSweptButRecentlyFetched]);
    const originalListByInstance = store.listByInstance;
    store.listByInstance = vi.fn(async (tenantId: string, connectorInstance: string) => {
      if (connectorInstance === brokenInstance.connectorInstance) {
        throw new Error(`cannot access connector sync state: tenant "${tenantId}" is not_found`);
      }
      return originalListByInstance(tenantId, connectorInstance);
    });
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource([
        brokenInstance,
        ...instancesWith([
          { containerKey: "ARCH", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        ]),
      ]),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    // Must resolve, not reject — the broken source's sweep failure is
    // isolated and logged, never left to reject the whole tick.
    await expect(runDueSyncs.execute()).resolves.toBeUndefined();

    // The healthy source's due sweep still ran in the same tick.
    expect(documentIngest.listDocumentRefs).toHaveBeenCalledWith(TENANT_ID, SOURCE);
  });

  it("does not run the sweep when every contributing container was swept within the sweep interval", async () => {
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new Error("must never be called — nothing is due this tick");
      },
    });
    const recentlySwept = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "existing-cursor",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const { store } = fakeSyncStateStore([recentlySwept]);
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 999_999_999_999, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:01.000Z"), // 1 second after the last sweep
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(documentIngest.listDocumentRefs).not.toHaveBeenCalled();
    expect(connector.calls).toEqual([]);
  });

  it("runs the sweep when AT LEAST ONE contributing container has never been swept, even though another was swept recently", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "c1", hasMore: false }),
      PRICING: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });
    const neverSwept = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "c1",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: null,
    });
    const recentlySwept = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "PRICING",
      cursor: "c1",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const { store } = fakeSyncStateStore([neverSwept, recentlySwept]);
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        // Huge sync intervals -> the fetch cadence is never due; only the
        // sweep cadence (evaluated across BOTH containers) should fire.
        { containerKey: "ARCH", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        { containerKey: "PRICING", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(documentIngest.listDocumentRefs).toHaveBeenCalledWith(TENANT_ID, SOURCE);
  });

  it("runs the sweep exactly when elapsed time since the last sweep equals the sweep interval", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });
    const state = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "c1",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const { store } = fakeSyncStateStore([state]);
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        // Huge sync interval -> fetch cadence never due, isolates this
        // assertion to the sweep cadence's own boundary.
        { containerKey: "ARCH", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      // Exactly 3_600_000ms (the sweepIntervalMs) after lastSweepAt ->
      // elapsed === sweepIntervalMs, the >= boundary itself.
      clock: fixedClock("2026-07-24T01:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(documentIngest.listDocumentRefs).toHaveBeenCalledWith(TENANT_ID, SOURCE);
  });

  it("does NOT let a backoff-pending container's stale lastSweepAt keep the source sweep-due — a healthy sibling whose own sweep isn't due yet is not re-fetched (regression: sweep hammering during backoff)", async () => {
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new Error("must never be called — ARCH is still backing off");
      },
      PRICING: async () => {
        throw new Error("must never be called — PRICING's sweep isn't due and its fetch isn't due");
      },
    });
    // ARCH: months-stale lastSweepAt (would make the sweep due on every tick
    // under the old predicate), but a nextAttemptAt still in the future — the
    // sweep would only skip it anyway, so it must not drive sweep due-ness.
    const backingOff = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "c1",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-01-01T00:00:00.000Z",
      nextAttemptAt: "2026-07-24T00:30:00.000Z", // still in the future
    });
    // PRICING: healthy, swept recently — its own sweep cadence is NOT due.
    const healthyRecentlySwept = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "PRICING",
      cursor: "c1",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const { store } = fakeSyncStateStore([backingOff, healthyRecentlySwept]);
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        // Huge sync intervals -> the fetch cadence is never due; this tick
        // exercises the sweep cadence predicate alone.
        { containerKey: "ARCH", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        { containerKey: "PRICING", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:01.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    // No sweep ran: the healthy sibling was not re-fetched and the sweep's
    // listDocumentRefs was never consulted.
    expect(documentIngest.listDocumentRefs).not.toHaveBeenCalled();
    expect(connector.calls).toEqual([]);
  });

  it("makes the sweep due again as soon as the stuck container's backoff expires, driven by its stale lastSweepAt", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "c1", hasMore: false }),
      PRICING: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });
    const backoffJustExpired = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "c1",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-01-01T00:00:00.000Z", // stale — well past sweepIntervalMs
      nextAttemptAt: "2026-07-24T00:30:00.000Z", // exactly now -> no longer pending
    });
    const healthyRecentlySwept = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "PRICING",
      cursor: "c1",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const { store } = fakeSyncStateStore([backoffJustExpired, healthyRecentlySwept]);
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        { containerKey: "PRICING", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      // Exactly at ARCH's nextAttemptAt -> backoff no longer pending -> its
      // stale lastSweepAt drives the sweep immediately.
      clock: fixedClock("2026-07-24T00:30:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(documentIngest.listDocumentRefs).toHaveBeenCalledWith(TENANT_ID, SOURCE);
  });

  it("does NOT let a quarantined container's stale/never-set lastSweepAt keep the source sweep-due either — same mechanism as backoff (quarantine is terminal, so it could otherwise re-trigger forever)", async () => {
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new Error("must never be called — ARCH is quarantined");
      },
      PRICING: async () => {
        throw new Error("must never be called — PRICING's sweep isn't due and its fetch isn't due");
      },
    });
    const quarantinedNeverSwept = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "c1",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: null, // would read "never swept -> due" under the old predicate
      quarantined: true,
    });
    const healthyRecentlySwept = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "PRICING",
      cursor: "c1",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z",
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const { store } = fakeSyncStateStore([quarantinedNeverSwept, healthyRecentlySwept]);
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        { containerKey: "PRICING", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:01.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(documentIngest.listDocumentRefs).not.toHaveBeenCalled();
    expect(connector.calls).toEqual([]);
  });
});

describe("RunDueSyncs — failure logging (architecture.md rule 12: cross-module port-call failures must be handled explicitly, not silently swallowed)", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it("treats a container removed mid-run as an expected stop: an info line, no failure log", async () => {
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new ContainerRemovedMidRunError(CONNECTOR_INSTANCE, "ARCH");
      },
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: fakeSyncStateStore().store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();

    expect(info).toHaveBeenCalledWith("connectors/runtime: container removed mid-run; sync stopped", expect.objectContaining({ containerKey: "ARCH" }));
    expect(consoleErrorSpy).not.toHaveBeenCalledWith("connectors/runtime: per-container fetch failed", expect.anything());
  });

  it("logs a due container's fetch failure — isolation must not mean invisibility", async () => {
    const fetchError = new Error("boom — ARCH's connector is broken");
    const connector = perContainerConnector({
      ARCH: async () => {
        throw fetchError;
      },
    });
    const { store } = fakeSyncStateStore();

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    // Still resolves (isolation preserved) — but the failure is now logged.
    await expect(runDueSyncs.execute()).resolves.toBeUndefined();

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "connectors/runtime: per-container fetch failed",
      expect.objectContaining({
        tenantId: TENANT_ID,
        connectorInstance: CONNECTOR_INSTANCE,
        containerKey: "ARCH",
        error: fetchError,
      }),
    );
  });

  it("regression: a sync-state upsert failure on the page-success persist is logged, not silently lost — the cursor stays unadvanced and the container stays due next tick", async () => {
    // Reproduces the production incident this fix was written for: a page
    // delivers successfully, but persisting its cursor (SyncContainer's
    // `syncStateStore.upsert` at the page-success step) throws. Before this
    // fix, that thrown error propagated out of `SyncContainer.execute` and
    // was caught by `runContainerFetchIfDue`'s bare `catch {}` with zero
    // trace — `connector_sync_state` never advanced, the container looked
    // permanently "due", and nothing in the logs said why. The fixture
    // (`throwOnUpsertCall: 1`) is the same one already used to prove
    // SyncContainer's own delivery-before-persist ordering in
    // sync-container.test.ts's "delivers a page's events BEFORE persisting
    // its cursor" test — this test proves the SAME failure is no longer
    // invisible one layer up, at the scheduler.
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "new-cursor", hasMore: false }),
    });
    // Seeded with a recent lastSweepAt so ONLY the fetch cadence is due this
    // tick — isolates the scripted upsert failure to the ONE call under
    // test (the fetch pass's page-success persist) instead of also letting
    // an independently-due sweep pass make its own (unscripted, successful)
    // upsert call and mask the assertion below.
    const existingState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "existing-cursor",
      lastIncrementalAt: "2026-01-01T00:00:00.000Z", // stale -> fetch due
      lastSweepAt: "2026-07-24T00:00:00.000Z", // recent -> sweep not due
    });
    const { store } = fakeSyncStateStore([existingState], { throwOnUpsertCall: 1 });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    // Isolation is preserved — the tick still completes...
    await expect(runDueSyncs.execute()).resolves.toBeUndefined();

    // ...but the failure is now observable...
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "connectors/runtime: per-container fetch failed",
      expect.objectContaining({
        tenantId: TENANT_ID,
        connectorInstance: CONNECTOR_INSTANCE,
        containerKey: "ARCH",
        error: expect.objectContaining({ message: expect.stringContaining("scripted upsert failure") }),
      }),
    );

    // ...and, matching the real incident, the row never got updated: the
    // pre-run cursor/lastIncrementalAt survive unchanged, so the container
    // stays "due" and will be retried on the very next tick instead of
    // being stuck forever with no way back in.
    const state = await store.get(TENANT_ID, CONNECTOR_INSTANCE, "ARCH");
    expect(state?.cursor).toBe("existing-cursor");
    expect(state?.lastIncrementalAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("logs a whole-source sweep failure — isolation must not mean invisibility", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });
    const neverSwept = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "c1",
      lastIncrementalAt: "2026-07-24T00:00:00.000Z", // fetch cadence not due
      lastSweepAt: null, // sweep cadence due
    });
    const { store } = fakeSyncStateStore([neverSwept]);
    const sweepError = new Error("boom — listDocumentRefs is down");
    const documentIngest: DocumentIngest = {
      indexDocument: vi.fn(),
      deleteDocument: vi.fn(),
      listDocumentRefs: vi.fn(async () => {
        throw sweepError;
      }),
    } as unknown as DocumentIngest;

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        // Huge sync interval -> only the sweep cadence is due this tick.
        { containerKey: "ARCH", syncIntervalMs: 999_999_999_999, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(runDueSyncs.execute()).resolves.toBeUndefined();

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "connectors/runtime: whole-source sweep pass failed",
      expect.objectContaining({ tenantId: TENANT_ID, source: SOURCE, error: sweepError }),
    );
  });

  it("increments consecutiveFailureStreak across repeated ticks for both the per-instance and whole-source-sweep catches, and resets each after a subsequent success — the signal that distinguishes a one-off blip from a persistently-broken instance (these failures never touch connector_sync_state, so this in-memory streak is the only trace)", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });
    const { store } = fakeSyncStateStore();
    const originalListByInstance = store.listByInstance;
    // Per tick, `listByInstance` is called exactly twice — once from the
    // fetch pass (`runDuePerContainerFetches`), once from the sweep pass's
    // `readStatesByRef` — always in that order, since `execute()` awaits the
    // fetch pass fully before starting the sweep pass. Ticks 1-2 fail both
    // calls, tick 3 succeeds both, tick 4 fails both again.
    const outcomes: Array<"throw" | "ok"> = ["throw", "throw", "throw", "throw", "ok", "ok", "throw", "throw"];
    let callIndex = 0;
    store.listByInstance = vi.fn(async (tenantId: string, connectorInstance: string) => {
      const outcome = outcomes[callIndex] ?? "ok";
      callIndex += 1;
      if (outcome === "throw") {
        throw new Error(`cannot access connector sync state: tenant "${tenantId}" is not_found`);
      }
      return originalListByInstance(tenantId, connectorInstance);
    });

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute(); // tick 1: both passes fail (streak -> 1)
    await runDueSyncs.execute(); // tick 2: both passes fail again (streak -> 2)
    await runDueSyncs.execute(); // tick 3: both passes succeed (streak cleared)
    await runDueSyncs.execute(); // tick 4: both passes fail again (streak -> 1, NOT 3)

    const fieldsLoggedFor = (message: string): Record<string, unknown>[] =>
      consoleErrorSpy.mock.calls
        .filter(([loggedMessage]: unknown[]) => loggedMessage === message)
        .map(([, fields]: unknown[]) => fields as Record<string, unknown>);

    expect(fieldsLoggedFor("connectors/runtime: per-instance fetch failed").map((f) => f.consecutiveFailureStreak)).toEqual([1, 2, 1]);
    expect(fieldsLoggedFor("connectors/runtime: whole-source sweep pass failed").map((f) => f.consecutiveFailureStreak)).toEqual([1, 2, 1]);
  });
});

describe("RunDueSyncs — redundant per-container fetch launch guard", () => {
  it("skips a second, overlapping launch for the same container and logs it, instead of running a duplicate SyncContainer.execute — defense against the dogfood incident (2026-09-25) recurring via a different path", async () => {
    let fetchAllCallCount = 0;
    let signalFetchAllStarted: (() => void) | undefined;
    const fetchAllStarted = new Promise<void>((resolve) => {
      signalFetchAllStarted = resolve;
    });
    let resolveFirstFetch: (() => void) | undefined;
    const firstFetchBlocked = new Promise<void>((resolve) => {
      resolveFirstFetch = resolve;
    });
    const connector = perContainerConnector({
      ARCH: async () => {
        fetchAllCallCount += 1;
        signalFetchAllStarted?.();
        await firstFetchBlocked;
        return { events: [], cursor: "c1", hasMore: false };
      },
    });
    // Recent lastSweepAt isolates this test to the FETCH cadence only —
    // `runWholeSourceSweep` (the sweep cadence) constructs its OWN separate
    // `SyncContainer` internally and is NOT covered by this guard (out of
    // scope for this incident; see the class's per-`(tenant,source)` sweep
    // isolation instead), so an independently-due sweep here would call the
    // same connector's `fetchAll` through a different path and confound the
    // call-count assertion below.
    const initialState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: null,
      lastIncrementalAt: null,
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const { store } = fakeSyncStateStore([initialState]);
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    // Simulates two overlapping ticks dispatched for the same container — the
    // exact shape of the incident this guard defends against if the
    // scheduler's own `tickInFlight` guard is ever bypassed by a future
    // regression. Don't await the first before starting the second.
    const firstExecute = runDueSyncs.execute();
    // Deterministically wait until the first tick has actually claimed the
    // guard and reached the connector call (not just a fixed number of
    // microtask flushes) before firing the second, overlapping tick.
    await fetchAllStarted;
    const secondExecute = runDueSyncs.execute();

    resolveFirstFetch?.();
    await Promise.all([firstExecute, secondExecute]);

    // The connector's fetchAll was invoked exactly once — the second,
    // overlapping tick's attempt was skipped by the guard, not launched as a
    // duplicate execute() alongside the still-in-flight first one.
    expect(fetchAllCallCount).toBe(1);
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      "connectors/runtime: skipped a redundant per-container fetch launch — a previous execution for this container is still in flight",
      expect.objectContaining({ tenantId: TENANT_ID, connectorInstance: CONNECTOR_INSTANCE, containerKey: "ARCH" }),
    );

    consoleWarnSpy.mockRestore();
  });

  it("does not skip a later, non-overlapping launch — the guard is released once the prior execution settles", async () => {
    // A mutable clock (not `fixedClock`) so the SAME `RunDueSyncs` instance
    // (and therefore the SAME `containerFetchGuard`) can be reused across two
    // sequential, non-overlapping ticks — the guard's release behavior is
    // exactly what this test is proving, so it must not be reset by
    // constructing a fresh instance per tick.
    let currentTime = new Date("2026-07-24T00:00:00.000Z");
    const mutableClock = { now: () => currentTime };
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });
    // Recent lastSweepAt isolates this test to the fetch cadence only — see
    // the identical note in the previous test for why an independently-due
    // sweep would confound the fetchAll call-count assertion below.
    const initialState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: "ARCH",
      cursor: "existing-cursor",
      lastIncrementalAt: "2026-01-01T00:00:00.000Z", // stale -> fetch due immediately
      lastSweepAt: "2026-07-24T00:00:00.000Z",
    });
    const { store } = fakeSyncStateStore([initialState]);
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith([
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ])),
      clock: mutableClock,
      randomSource: fixedRandomSource(),
    });

    await runDueSyncs.execute();
    // Second tick, well past the sync interval and fully after the first
    // tick's `execute()` promise (and therefore its `finally`-released
    // guard) resolved — a genuinely new, non-overlapping launch for the same
    // container must proceed normally, not be mistaken for a duplicate.
    currentTime = new Date("2026-07-24T00:20:00.000Z");
    await runDueSyncs.execute();

    expect(connector.calls.filter((key) => key === "ARCH")).toHaveLength(2);
    expect(consoleWarnSpy).not.toHaveBeenCalled();

    consoleWarnSpy.mockRestore();
  });
});
