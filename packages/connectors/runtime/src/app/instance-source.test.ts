// The five use cases read their instances from a ConnectorInstanceSource on
// every call (plan-project-onboarding Phase 1): instances may appear or
// disappear between calls, and a failing source keeps the last good list.

import { describe, expect, it, vi } from "vitest";

import type { ConnectorInstanceSource } from "../domain/connector-instance-source.js";
import { ConnectorContainerNotFoundError } from "../domain/errors.js";
import type { Connector } from "../domain/spi.js";
import { readInstances } from "./read-instances.js";
import { RetryConnectorSync } from "./retry-connector-sync.js";
import { RunDueSyncs } from "./run-due-syncs.js";
import { SyncContainer } from "./sync-container.js";
import { fakeDocumentIngest, fakeSyncStateStore, fakeTenantResolver, fixedClock, fixedRandomSource } from "./test-support.js";
import { TriggerFullSync } from "./trigger-full-sync.js";
import { runWholeSourceSweep } from "./whole-source-sweep.js";
import type { ConnectorInstanceConfig } from "./types.js";

const TENANT = "11111111-1111-1111-1111-111111111111";

function instance(name: string, containerKey = "ARCH"): ConnectorInstanceConfig {
  return {
    connectorInstance: name,
    tenantId: TENANT,
    source: "confluence",
    defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
    containers: [{ containerKey, syncIntervalMs: 0, sweepIntervalMs: 0, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} }],
  };
}

/** A source scripted per call: a list, or an Error to reject with. */
function scripted(...steps: Array<readonly ConnectorInstanceConfig[] | Error>): ConnectorInstanceSource & { calls: number } {
  const source = {
    calls: 0,
    list: async () => {
      const step = steps[Math.min(source.calls++, steps.length - 1)]!;
      if (step instanceof Error) throw step;
      return step;
    },
  };
  return source;
}

const connector: Connector = {
  descriptor: { source: "confluence", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "space" },
  fetchChanges: async () => ({ events: [], cursor: "c", hasMore: false }),
  fetchAll: async () => ({ events: [], cursor: "c", hasMore: false }),
};

function deps(instanceSource: ConnectorInstanceSource, extra: object = {}) {
  return {
    connectorRegistry: new Map([["confluence", connector]]),
    syncStateStore: fakeSyncStateStore().store,
    documentIngest: fakeDocumentIngest(),
    tenantResolver: fakeTenantResolver(),
    instanceSource,
    clock: fixedClock("2026-07-24T00:00:00.000Z"),
    randomSource: fixedRandomSource(),
    ...extra,
  };
}

describe("readInstances", () => {
  it("returns the source's current list on every call", async () => {
    const source = scripted([instance("a")], [instance("a"), instance("b")], []);
    const names = async () => (await readInstances({ instanceSource: source })).map((i) => i.connectorInstance);
    expect(await names()).toEqual(["a"]);
    expect(await names()).toEqual(["a", "b"]);
    expect(await names()).toEqual([]);
  });

  it("keeps the last good list when the source then fails, and counts the error", async () => {
    const instanceSourceError = vi.fn();
    const metrics = { syncRun: vi.fn(), sweep: vi.fn(), sweepDeleted: vi.fn(), instanceSourceError };
    const source = scripted([instance("a")], new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await readInstances({ instanceSource: source, metrics });
    const kept = await readInstances({ instanceSource: source, metrics });

    expect(kept.map((i) => i.connectorInstance)).toEqual(["a"]);
    expect(instanceSourceError).toHaveBeenCalledTimes(1);
  });

  it("falls back to the env instances when the source fails before any success", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const got = await readInstances({ instanceSource: scripted(new Error("down")), fallbackInstances: [instance("env")] });
    expect(got.map((i) => i.connectorInstance)).toEqual(["env"]);
  });

  it("rethrows when it has neither a last good list nor a fallback", async () => {
    await expect(readInstances({ instanceSource: scripted(new Error("down")) })).rejects.toThrow("down");
  });
});

describe("the five use cases read the source per call", () => {
  it("SyncContainer: sees an instance that appears later, keeps it when the source fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = new SyncContainer(deps(scripted([], [instance("late")], new Error("down"))));
    await expect(run.execute(TENANT, "late", "ARCH", "incremental")).rejects.toThrow("no configured container");
    await expect(run.execute(TENANT, "late", "ARCH", "incremental")).resolves.toBeDefined();
    await expect(run.execute(TENANT, "late", "ARCH", "incremental")).resolves.toBeDefined();
  });

  it("RetryConnectorSync: rejects a container that disappeared, accepts it while the source fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const retry = new RetryConnectorSync(deps(scripted([instance("a")], new Error("down"), [])));
    await expect(retry.execute(TENANT, "a", "ARCH")).resolves.toEqual({ status: "requested" });
    await expect(retry.execute(TENANT, "a", "ARCH")).resolves.toEqual({ status: "requested" });
    await expect(retry.execute(TENANT, "a", "ARCH")).rejects.toBeInstanceOf(ConnectorContainerNotFoundError);
  });

  it("TriggerFullSync: runs on the last good list when the source fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const trigger = new TriggerFullSync(deps(scripted([instance("a")], new Error("down")), { documentIngest: fakeDocumentIngest() }));
    await trigger.execute(TENANT, "confluence");
    await expect(trigger.execute(TENANT, "confluence")).resolves.toBeUndefined();
  });

  it("whole-source sweep: reads the source's containers, not a boot-time list", async () => {
    const result = await runWholeSourceSweep(TENANT, "confluence", deps(scripted([instance("a", "ARCH")])));
    expect([...result.containerOutcomes.keys()]).toEqual(["a:ARCH"]);
  });

  it("RunDueSyncs: syncs an instance that appears between ticks and keeps it through a source failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetched: string[] = [];
    const spy: Connector = { ...connector, fetchAll: async (req) => (fetched.push(req.containerKey), connector.fetchAll(req)), fetchChanges: async (req) => (fetched.push(req.containerKey), connector.fetchChanges(req)) };
    const runDue = new RunDueSyncs(
      deps(scripted([], [], [instance("a")], [instance("a")], new Error("down")), { connectorRegistry: new Map([["confluence", spy]]) }),
    );
    await runDue.execute(); // two reads (fetch pass, sweep pass): empty
    expect(fetched).toEqual([]);
    await runDue.execute();
    expect(fetched).toContain("ARCH");
    fetched.length = 0;
    await runDue.execute(); // source now fails; last good still syncs
    expect(fetched).toContain("ARCH");
  });
});
