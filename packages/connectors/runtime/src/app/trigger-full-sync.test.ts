// Unit tests for TriggerFullSync (docs/plans/plan-phase-3.md "App use cases
// and their entry-point status" — the public, ops/scheduler-triggered entry
// point).

import { StaticConnectorInstanceSource } from "../domain/connector-instance-source.js";
import { describe, expect, it } from "vitest";

import type { Connector, ConnectorDescriptor, FetchRequest, FetchResponse } from "../domain/spi.js";
import { TriggerFullSync } from "./trigger-full-sync.js";
import { fakeDocumentIngest, fakeSyncStateStore, fakeTenantResolver, fixedClock, fixedRandomSource } from "./test-support.js";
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

function upsertEvent(sourceId: string) {
  return {
    type: "upsert" as const,
    document: {
      sourceId,
      sourceUrl: null,
      title: null,
      content: "content",
      format: "html" as const,
      assertedAt: "2026-07-01T00:00:00.000Z",
      metadata: {},
    },
  };
}

function perContainerConnector(
  handlers: Record<string, () => Promise<FetchResponse>>,
): Connector & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    descriptor: DESCRIPTOR,
    fetchChanges: async (_req: FetchRequest) => {
      throw new Error("TriggerFullSync must always use fetchAll, never fetchChanges");
    },
    fetchAll: async (req: FetchRequest) => {
      calls.push(req.containerKey);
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

const TWO_CONTAINERS: ConnectorInstanceConfig["containers"] = [
  { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
  { containerKey: "PRICING", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
];

describe("TriggerFullSync", () => {
  it("re-upserts via IndexDocument for every configured container when no containerKey is given, then sweeps", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [upsertEvent("arch-1")], cursor: "c1", hasMore: false }),
      PRICING: async () => ({ events: [upsertEvent("pricing-1")], cursor: "c1", hasMore: false }),
    });
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });
    const { store } = fakeSyncStateStore();

    const useCase = new TriggerFullSync({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith(TWO_CONTAINERS)),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await useCase.execute(TENANT_ID, SOURCE);

    // Every configured container is upserted at least once (the explicit
    // targeted full-sync step); both are hit AGAIN by the trailing
    // whole-source sweep's own fetchAll pass (plan-phase-3.md: "via
    // SyncContainer(..., 'full'), THEN runs the whole-source sweep" — two
    // separate steps, not a dedup — so each container's fetchAll runs
    // twice this call).
    expect(connector.calls.filter((key) => key === "ARCH")).toHaveLength(2);
    expect(connector.calls.filter((key) => key === "PRICING")).toHaveLength(2);
    expect(new Set(documentIngest.indexDocumentCalls.map((c) => c.sourceID))).toEqual(
      new Set([`${CONNECTOR_INSTANCE}:arch-1`, `${CONNECTOR_INSTANCE}:pricing-1`]),
    );
    // The whole-source sweep ran afterward (its own listDocumentRefs call
    // is the observable proof — the interaction IS the contract here).
    expect(documentIngest.listDocumentRefs).toHaveBeenCalledWith(TENANT_ID, SOURCE);
    // NEVER calls indexing's ops-only ReindexDocument.
    expect(documentIngest.reindexDocument).not.toHaveBeenCalled();
  });

  it("targets only the given containerKey for the explicit full-sync step, but the trailing sweep still covers the whole source", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [upsertEvent("arch-1")], cursor: "c1", hasMore: false }),
      PRICING: async () => ({ events: [upsertEvent("pricing-1")], cursor: "c1", hasMore: false }),
    });
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });
    const { store } = fakeSyncStateStore();

    const useCase = new TriggerFullSync({
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith(TWO_CONTAINERS)),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await useCase.execute(TENANT_ID, SOURCE, "ARCH");

    // ARCH: once from the explicit targeted step, once again from the
    // sweep. PRICING: only from the sweep (the explicit step honored the
    // containerKey filter and never touched it) — the count difference is
    // the observable proof the filter applied only to the explicit step.
    expect(connector.calls.filter((key) => key === "ARCH")).toHaveLength(2);
    expect(connector.calls.filter((key) => key === "PRICING")).toHaveLength(1);
    expect(documentIngest.reindexDocument).not.toHaveBeenCalled();
  });

  it("refuses to run when the (tenant, source) has zero configured containers, rather than sweeping an empty live set", async () => {
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [{ sourceID: "acme-confluence:would-be-deleted" }] });
    const { store } = fakeSyncStateStore();

    const useCase = new TriggerFullSync({
      connectorRegistry: new Map(),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith(TWO_CONTAINERS)), // configures "confluence", not "github"
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(useCase.execute(TENANT_ID, "github")).rejects.toThrow(/no configured containers/);
    expect(documentIngest.deleteDocumentCalls).toEqual([]);
  });

  it("throws when an explicit containerKey isn't configured", async () => {
    const documentIngest = fakeDocumentIngest();
    const { store } = fakeSyncStateStore();

    const useCase = new TriggerFullSync({
      connectorRegistry: new Map([[SOURCE, perContainerConnector({})]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instancesWith(TWO_CONTAINERS)),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(useCase.execute(TENANT_ID, SOURCE, "NO-SUCH-CONTAINER")).rejects.toThrow(/no configured container/);
  });
});
