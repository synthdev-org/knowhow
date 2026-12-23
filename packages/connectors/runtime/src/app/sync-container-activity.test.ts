// SyncContainer's in-flight activity hooks (docs/specs/spec-activity.md).
import { describe, expect, it } from "vitest";

import { InMemorySyncActivity } from "../adapters/memory/in-memory-sync-activity.js";
import { ConnectorError } from "../domain/connector-error.js";
import { StaticConnectorInstanceSource, type ConnectorInstanceConfig } from "../domain/connector-instance-source.js";
import type { SyncActivityRecorder } from "../domain/sync-activity.js";
import type { Connector, FetchRequest } from "../domain/spi.js";
import { SyncContainer, type SyncContainerDeps } from "./sync-container.js";
import { fakeDocumentIngest, fakeSyncStateStore, fakeTenantResolver, fixedClock, fixedRandomSource } from "./test-support.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const NOW = "2026-07-24T00:00:00.000Z";
const DESCRIPTOR = { source: "confluence", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "space" };

function instances() {
  return [
    {
      connectorInstance: "inst",
      tenantId: TENANT,
      source: "confluence",
      defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containers: ["A", "B"].map((containerKey) => ({
        containerKey,
        syncIntervalMs: 900_000,
        sweepIntervalMs: 86_400_000,
        backfillMaxPagesPerHour: 60,
        contextDefaultsOverride: {},
      })),
    },
  ] as ConnectorInstanceConfig[];
}

function build(connector: Connector, syncActivity: SyncActivityRecorder | undefined, extra: Partial<SyncContainerDeps> = {}) {
  return new SyncContainer({
    connectorRegistry: new Map([["confluence", connector]]),
    syncStateStore: fakeSyncStateStore().store,
    documentIngest: fakeDocumentIngest(),
    tenantResolver: fakeTenantResolver(),
    instanceSource: new StaticConnectorInstanceSource(instances()),
    clock: fixedClock(NOW),
    randomSource: fixedRandomSource(),
    ...(syncActivity ? { syncActivity } : {}),
    ...extra,
  });
}

const page = (cursor: string, hasMore: boolean) => ({ events: [], cursor, hasMore });

describe("SyncContainer sync activity", () => {
  it("registers the run on start and counts each delivered page while in flight", async () => {
    const reg = new InMemorySyncActivity(() => "r1");
    const seen: number[] = [];
    const connector: Connector = {
      descriptor: DESCRIPTOR,
      fetchAll: async () => {
        throw new Error("unused");
      },
      fetchChanges: async (req: FetchRequest) => {
        const inFlight = reg.listInFlight(TENANT, new Date(NOW));
        seen.push(inFlight[0]?.pagesDeliveredThisRun ?? -1);
        expect(inFlight[0]).toMatchObject({ connectorInstance: "inst", containerKey: "A", mode: "incremental", cadence: "fetch", startedAt: NOW });
        return req.cursor === null ? page("c1", true) : page("c2", false);
      },
    };
    await build(connector, reg).execute(TENANT, "inst", "A", "incremental");
    expect(seen).toEqual([0, 1]);
    expect(reg.listInFlight(TENANT, new Date(NOW))).toEqual([]);
  });

  it("records mode full and cadence sweep", async () => {
    const reg = new InMemorySyncActivity(() => "r1");
    let entry: unknown;
    const connector: Connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async () => {
        throw new Error("unused");
      },
      fetchAll: async () => {
        entry = reg.listInFlight(TENANT, new Date(NOW))[0];
        return page("c", false);
      },
    };
    await build(connector, reg).execute(TENANT, "inst", "A", "full", { cadence: "sweep" });
    expect(entry).toMatchObject({ mode: "full", cadence: "sweep" });
  });

  it("clears the run after a ConnectorError outcome", async () => {
    const reg = new InMemorySyncActivity(() => "r1");
    const connector: Connector = {
      descriptor: DESCRIPTOR,
      fetchAll: async () => page("c", false),
      fetchChanges: async () => {
        throw new ConnectorError("transient", "boom");
      },
    };
    const out = await build(connector, reg).execute(TENANT, "inst", "A", "incremental");
    expect(out.status).not.toBe("ok");
    expect(reg.listInFlight(TENANT, new Date(NOW))).toEqual([]);
  });

  it("clears the run when the connector throws a non-ConnectorError", async () => {
    const reg = new InMemorySyncActivity(() => "r1");
    const connector: Connector = {
      descriptor: DESCRIPTOR,
      fetchAll: async () => page("c", false),
      fetchChanges: async () => {
        throw new Error("crash");
      },
    };
    await expect(build(connector, reg).execute(TENANT, "inst", "A", "incremental")).rejects.toThrow("crash");
    expect(reg.listInFlight(TENANT, new Date(NOW))).toEqual([]);
  });

  it("clears the run when the backfill throttle denies the page", async () => {
    const reg = new InMemorySyncActivity(() => "r1");
    const connector: Connector = {
      descriptor: DESCRIPTOR,
      fetchAll: async () => page("c", false),
      fetchChanges: async () => page("c", false),
    };
    const out = await build(connector, reg, { backfillThrottle: { tryConsumePage: () => false } as never }).execute(TENANT, "inst", "A", "full");
    expect(out.status).toBe("rescheduled");
    expect(reg.listInFlight(TENANT, new Date(NOW))).toEqual([]);
  });

  it("counts delivered and failed documents against the in-flight run", async () => {
    const reg = new InMemorySyncActivity(() => "r1");
    const seen: Array<{ delivered: number; failed: number }> = [];
    const doc = (sourceId: string) => ({
      type: "upsert" as const,
      document: { sourceId, sourceUrl: null, title: null, content: "c", format: "html" as const, assertedAt: NOW, metadata: {} },
    });
    const connector: Connector = {
      descriptor: DESCRIPTOR,
      fetchAll: async () => {
        throw new Error("unused");
      },
      fetchChanges: async () => ({ events: [doc("ok"), doc("bad")], cursor: "c", hasMore: false }),
    };
    const ingest = fakeDocumentIngest({
      indexDocumentImpl: async (input) => {
        const [entry] = reg.listInFlight(TENANT, new Date(NOW));
        seen.push({ delivered: entry?.documentsDelivered ?? -1, failed: entry?.documentsFailed ?? -1 });
        if (input.sourceID.endsWith("bad")) throw new Error("nope");
        return {} as never;
      },
    });
    await build(connector, reg, { documentIngest: ingest }).execute(TENANT, "inst", "A", "incremental");
    // The count seen by the 2nd document includes the 1st one's success.
    expect(seen).toEqual([
      { delivered: 0, failed: 0 },
      { delivered: 1, failed: 0 },
    ]);
  });

  it("does not register a run when tenant or config validation fails", async () => {
    const calls: string[] = [];
    const rec: SyncActivityRecorder = { begin: () => (calls.push("begin"), "x"), pageDelivered: () => undefined, documentProcessed: () => undefined, end: () => undefined };
    const connector: Connector = { descriptor: DESCRIPTOR, fetchAll: async () => page("c", false), fetchChanges: async () => page("c", false) };
    await expect(build(connector, rec).execute(TENANT, "inst", "NOPE", "incremental")).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("shows two containers running concurrently, then none", async () => {
    const reg = new InMemorySyncActivity(
      (() => {
        let n = 0;
        return () => `r${++n}`;
      })(),
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = 0;
    let bothStarted!: () => void;
    const both = new Promise<void>((r) => (bothStarted = r));
    const connector: Connector = {
      descriptor: DESCRIPTOR,
      fetchAll: async () => page("c", false),
      fetchChanges: async () => {
        if (++started === 2) bothStarted();
        await gate;
        return page("c", false);
      },
    };
    const sc = build(connector, reg);
    const runs = Promise.all([sc.execute(TENANT, "inst", "A", "incremental"), sc.execute(TENANT, "inst", "B", "incremental")]);
    await both;
    expect(reg.listInFlight(TENANT, new Date(NOW)).map((e) => e.containerKey).sort()).toEqual(["A", "B"]);
    expect(reg.listInFlight("other-tenant", new Date(NOW))).toEqual([]);
    release();
    await runs;
    expect(reg.listInFlight(TENANT, new Date(NOW))).toEqual([]);
  });

  it("never lets a failing recorder break or alter the sync", async () => {
    const bad: SyncActivityRecorder = {
      begin: () => {
        throw new Error("x");
      },
      pageDelivered: () => {
        throw new Error("x");
      },
      documentProcessed: () => {
        throw new Error("x");
      },
      end: () => {
        throw new Error("x");
      },
    };
    const connector: Connector = { descriptor: DESCRIPTOR, fetchAll: async () => page("c", false), fetchChanges: async () => page("c", false) };
    await expect(build(connector, bad).execute(TENANT, "inst", "A", "incremental")).resolves.toMatchObject({ status: "ok" });
    const half: SyncActivityRecorder = { ...bad, begin: () => "id" };
    await expect(build(connector, half).execute(TENANT, "inst", "A", "incremental")).resolves.toMatchObject({ status: "ok" });
  });

  it("works with no recorder supplied", async () => {
    const connector: Connector = { descriptor: DESCRIPTOR, fetchAll: async () => page("c", false), fetchChanges: async () => page("c", false) };
    await expect(build(connector, undefined).execute(TENANT, "inst", "A", "incremental")).resolves.toMatchObject({ status: "ok" });
  });
});
