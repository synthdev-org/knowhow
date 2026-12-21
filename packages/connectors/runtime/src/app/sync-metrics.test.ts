import { StaticConnectorInstanceSource } from "../domain/connector-instance-source.js";
import { describe, expect, it, vi } from "vitest";

import { ConnectorError } from "../domain/connector-error.js";
import type { Connector } from "../domain/spi.js";
import type { SyncMetrics } from "./sync-metrics.js";
import { fakeDocumentIngest, fakeSyncStateStore, fakeTenantResolver, fixedClock, fixedRandomSource } from "./test-support.js";
import type { ConnectorInstanceConfig } from "./types.js";
import { runWholeSourceSweep } from "./whole-source-sweep.js";

const instances: ConnectorInstanceConfig[] = [
  {
    connectorInstance: "acme",
    tenantId: "t1",
    source: "notion",
    defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
    containers: [{ containerKey: "kb", syncIntervalMs: 1, sweepIntervalMs: 1, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} }],
  },
];

const document = { sourceId: "a", sourceUrl: null, title: null, content: "c", format: "markdown" as const, assertedAt: "2026-01-01T00:00:00.000Z", metadata: {} };

async function sweep(fetchAll: Connector["fetchAll"], opts: { indexFails?: boolean } = {}) {
  const calls: unknown[][] = [];
  const metrics: SyncMetrics = {
    syncRun: (...a) => void calls.push(["run", ...a]),
    sweep: (source, result) => void calls.push(["sweep", source, result]),
    sweepDeleted: (source) => void calls.push(["deleted", source]),
  };
  const connector: Connector = {
    descriptor: { source: "notion", supportsIncremental: false, supportsDeletionEvents: false, containerNoun: "root" },
    fetchChanges: fetchAll,
    fetchAll,
  };
  await runWholeSourceSweep("t1", "notion", {
    connectorRegistry: new Map([["notion", connector]]),
    syncStateStore: fakeSyncStateStore().store,
    documentIngest: fakeDocumentIngest({
      listDocumentRefsResult: [{ sourceID: "acme:gone" }],
      ...(opts.indexFails ? { indexDocumentImpl: async () => Promise.reject(new Error("boom")) } : {}),
    }),
    tenantResolver: fakeTenantResolver(),
    instanceSource: new StaticConnectorInstanceSource(instances),
    clock: fixedClock("2026-01-01T00:00:00.000Z"),
    randomSource: fixedRandomSource(),
    metrics,
  });
  return calls;
}

const onePage: Connector["fetchAll"] = async () => ({ events: [{ type: "upsert", document }], cursor: "{}", hasMore: false });

describe("sync metrics", () => {
  it("reports a clean sweep and each document it deleted", async () => {
    expect(await sweep(onePage)).toEqual([["run", "notion", "ok"], ["deleted", "notion"], ["sweep", "notion", "clean"]]);
  });

  it("reports skipped deletes and logs why, with the tenant", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = await sweep(async () => {
      throw new ConnectorError("rate_limited", "slow down");
    });
    expect(calls).toEqual([["run", "notion", "rate_limited"], ["sweep", "notion", "deletes_skipped"]]);
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ tenantId: "t1", errors: { "acme:kb": "slow down" } }));
    warn.mockRestore();
  });

  it("reports a document that failed to index", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await sweep(onePage, { indexFails: true }))[0]).toEqual(["run", "notion", "document_error"]);
    warn.mockRestore();
  });

  it("reports a quarantine", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = await sweep(async () => {
      throw new ConnectorError("auth", "no");
    });
    expect(calls[0]).toEqual(["run", "notion", "quarantined"]);
    warn.mockRestore();
  });
});
