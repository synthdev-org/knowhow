// Unit tests for runWholeSourceSweep (docs/plans/plan-phase-3.md
// "Sweep-diff deletion"): whole-source union of every configured
// container's fetchAll live set, diffed against listDocumentRefs, gated by
// the incomplete-live-set skip guard.
//
// Both containers share one `(tenant, source)` connector registry entry
// (real plugins dispatch internally on `req.containerKey`), so these fixtures
// use a small hand-rolled `Connector` (not `FakeConnector`) wherever a
// scenario needs genuinely different behavior per container — `FakeConnector`
// scripts by request CURSOR, not by `containerKey`, so it can't itself
// distinguish two containers that both start from `cursor: null`.

import { StaticConnectorInstanceSource } from "../domain/connector-instance-source.js";
import { describe, expect, it } from "vitest";

import { InMemoryBackfillThrottle } from "../domain/backfill-throttle.js";
import { ConnectorError } from "../domain/connector-error.js";
import type { Connector, ConnectorDescriptor, FetchRequest, FetchResponse } from "../domain/spi.js";
import { runWholeSourceSweep } from "./whole-source-sweep.js";
import { fakeDocumentIngest, fakeSyncStateStore, fakeTenantResolver, fixedClock, fixedRandomSource, makeSyncState } from "./test-support.js";
import type { ConnectorInstanceConfig } from "./types.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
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

/** A `Connector` whose `fetchAll` dispatches per `req.containerKey` — the
 *  shape a real plugin has, and what these multi-container scenarios need. */
function perContainerConnector(fetchAllByContainer: Record<string, () => Promise<FetchResponse>>): Connector {
  return {
    descriptor: DESCRIPTOR,
    fetchChanges: async (_req: FetchRequest) => {
      throw new Error("not used in these sweep tests");
    },
    fetchAll: async (req: FetchRequest) => {
      const handler = fetchAllByContainer[req.containerKey];
      if (!handler) throw new Error(`no scripted fetchAll for container "${req.containerKey}"`);
      return handler();
    },
  };
}

function twoContainerInstances(): ConnectorInstanceConfig[] {
  return [
    {
      connectorInstance: "acme-confluence",
      tenantId: TENANT_ID,
      source: SOURCE,
      defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containers: [
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        { containerKey: "PRICING", syncIntervalMs: 900_000, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ],
    },
  ];
}

describe("runWholeSourceSweep", () => {
  it("unions every contributing container's live set and deletes exactly the documents no longer live", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [upsertEvent("arch-page")], cursor: "c1", hasMore: false }),
      PRICING: async () => ({ events: [upsertEvent("pricing-page")], cursor: "c1", hasMore: false }),
    });

    const documentIngest = fakeDocumentIngest({
      listDocumentRefsResult: [
        { sourceID: "acme-confluence:arch-page" },
        { sourceID: "acme-confluence:pricing-page" },
        { sourceID: "acme-confluence:deleted-page" },
      ],
    });
    const { store } = fakeSyncStateStore();

    const result = await runWholeSourceSweep(TENANT_ID, SOURCE, {
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(twoContainerInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    expect(result.skipped).toBe(false);
    expect(result.deleted).toEqual(["acme-confluence:deleted-page"]);
    expect(documentIngest.deleteDocumentCalls.map((c) => c.sourceID)).toEqual(["acme-confluence:deleted-page"]);
  });

  it("suppresses deletes when a container's fetchAll succeeds but one of its documents fails to index (incomplete live set, not just a thrown ConnectorError)", async () => {
    // ARCH's fetchAll itself completes cleanly (no ConnectorError) but one
    // of its two documents fails at indexDocument — SyncContainer isolates
    // that per-document failure (still returns status: "ok"), so the guard
    // must key off `lastDocumentError`, not just the connector-level
    // outcome, or this document gets wrongly diffed as "no longer live" and
    // deleted despite still existing at the source.
    const connector = perContainerConnector({
      ARCH: async () => ({
        events: [upsertEvent("bad-page"), upsertEvent("good-page")],
        cursor: "c1",
        hasMore: false,
      }),
      PRICING: async () => ({ events: [upsertEvent("pricing-page")], cursor: "c1", hasMore: false }),
    });

    const documentIngest = fakeDocumentIngest({
      indexDocumentImpl: async (input) => {
        if (input.sourceID.endsWith("bad-page")) throw new Error("transient index failure");
        return { documentId: input.sourceID, chunksIndexed: 1 };
      },
      listDocumentRefsResult: [
        { sourceID: "acme-confluence:bad-page" },
        { sourceID: "acme-confluence:pricing-page" },
      ],
    });
    const { store } = fakeSyncStateStore();

    const result = await runWholeSourceSweep(TENANT_ID, SOURCE, {
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(twoContainerInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    // Without the fix, ARCH reads as "ok", "bad-page" is absent from the
    // live set (its indexDocument call failed) but still present in
    // listDocumentRefs from a prior cycle, and the diff wrongly schedules
    // it for deletion even though it still exists at the source.
    expect(result.skipped).toBe(true);
    expect(result.deleted).toEqual([]);
    expect(documentIngest.deleteDocumentCalls).toEqual([]);
    expect(result.containerOutcomes.get("acme-confluence:ARCH")).toBe("errored");
    // PRICING's own healing upsert still landed even though the whole
    // source's delete phase was suppressed.
    expect(documentIngest.indexDocumentCalls.map((c) => c.sourceID)).toContain("acme-confluence:pricing-page");
  });

  it("suppresses ALL deletes when any contributing container's fetchAll errors (incomplete-live-set skip guard) — but healing upserts from OK containers still land", async () => {
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new ConnectorError("transient", "space unreachable");
      },
      PRICING: async () => ({ events: [upsertEvent("healed-page")], cursor: "c1", hasMore: false }),
    });

    const documentIngest = fakeDocumentIngest({
      listDocumentRefsResult: [{ sourceID: "acme-confluence:stale-page" }],
    });
    const { store } = fakeSyncStateStore();

    const result = await runWholeSourceSweep(TENANT_ID, SOURCE, {
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(twoContainerInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    expect(result.skipped).toBe(true);
    expect(result.deleted).toEqual([]);
    expect(documentIngest.deleteDocumentCalls).toEqual([]);
    // PRICING's healing upsert still landed even though the delete phase
    // was suppressed.
    expect(documentIngest.indexDocumentCalls.map((c) => c.sourceID)).toEqual(["acme-confluence:healed-page"]);
  });

  it("gates every container off ONE batched listByInstance read per instance, keeping only SyncContainer's own execution-time gets", async () => {
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [], cursor: "c1", hasMore: false }),
      PRICING: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });
    const { store } = fakeSyncStateStore();

    await runWholeSourceSweep(TENANT_ID, SOURCE, {
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(twoContainerInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    // The batched gate read IS the contract under test (rule-testing rule
    // 2's carve-out): both containers' quarantine/backoff gates come from
    // one listByInstance call for their shared instance...
    expect(store.listByInstance).toHaveBeenCalledTimes(1);
    // ...while each container's execute still performs its own fresh
    // execution-time priorState read (shared with TriggerFullSync) — one
    // get per executed container, and no per-container gets for gating.
    expect(store.get).toHaveBeenCalledTimes(2);
  });

  it("treats an already-quarantined container as incomplete without attempting its fetchAll", async () => {
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new Error("must never be called — ARCH is already quarantined");
      },
      PRICING: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });

    const quarantinedState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
      quarantined: true,
    });
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [{ sourceID: "acme-confluence:stale" }] });
    const { store } = fakeSyncStateStore([quarantinedState]);

    const result = await runWholeSourceSweep(TENANT_ID, SOURCE, {
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(twoContainerInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    expect(result.skipped).toBe(true);
    expect(result.containerOutcomes.get("acme-confluence:ARCH")).toBe("quarantined");
  });

  it("records a backoff-pending container as 'deferred' — deliberately skipped, not 'errored' — without attempting its fetchAll, while still suppressing deletes (backoff gate)", async () => {
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new Error("must never be called — ARCH still has a pending backoff");
      },
      PRICING: async () => ({ events: [], cursor: "c1", hasMore: false }),
    });

    const backoffState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
      quarantined: false,
      nextAttemptAt: "2026-07-24T00:05:00.000Z", // still in the future relative to the fixed clock below
    });
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [{ sourceID: "acme-confluence:stale" }] });
    const { store } = fakeSyncStateStore([backoffState]);

    const result = await runWholeSourceSweep(TENANT_ID, SOURCE, {
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(twoContainerInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    // ARCH's fetchAll was never attempted (it would have thrown if it were).
    // Its outcome is 'deferred' — distinguishable from an attempted-and-
    // failed 'errored' — yet its incomplete live set still suppresses the
    // whole-source delete phase exactly like an error would.
    expect(result.containerOutcomes.get("acme-confluence:ARCH")).toBe("deferred");
    expect(result.skipped).toBe(true);
    expect(result.deleted).toEqual([]);
    expect(documentIngest.deleteDocumentCalls).toEqual([]);
  });

  it("composes the backfill page budget per container even within one whole-source sweep — one container's exhaustion never throttles another", async () => {
    // ARCH is configured with a 1-page/hour budget but has 2 pages to page
    // through; PRICING has a 3-page/hour budget and exactly 3 pages. If the
    // budget were (incorrectly) one shared/aggregate bucket for the whole
    // sweep, PRICING would also be starved by ARCH's exhaustion.
    const instances: ConnectorInstanceConfig[] = [
      {
        connectorInstance: "acme-confluence",
        tenantId: TENANT_ID,
        source: SOURCE,
        defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        containers: [
          {
            containerKey: "ARCH",
            syncIntervalMs: 900_000,
            sweepIntervalMs: 3_600_000,
            backfillMaxPagesPerHour: 1,
            contextDefaultsOverride: {},
          },
          {
            containerKey: "PRICING",
            syncIntervalMs: 900_000,
            sweepIntervalMs: 3_600_000,
            backfillMaxPagesPerHour: 3,
            contextDefaultsOverride: {},
          },
        ],
      },
    ];

    const pagesByContainer: Record<string, FetchResponse[]> = {
      ARCH: [
        { events: [upsertEvent("arch-page-1")], cursor: "a1", hasMore: true },
        { events: [upsertEvent("arch-page-2")], cursor: "a2", hasMore: false },
      ],
      PRICING: [
        { events: [upsertEvent("pricing-page-1")], cursor: "p1", hasMore: true },
        { events: [upsertEvent("pricing-page-2")], cursor: "p2", hasMore: true },
        { events: [upsertEvent("pricing-page-3")], cursor: "p3", hasMore: false },
      ],
    };
    const fetchAllCallCounts: Record<string, number> = { ARCH: 0, PRICING: 0 };
    const connector: Connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async () => {
        throw new Error("not used in this sweep test");
      },
      fetchAll: async (req: FetchRequest) => {
        const callIndex = fetchAllCallCounts[req.containerKey] ?? 0;
        const page = pagesByContainer[req.containerKey]?.[callIndex];
        if (!page) throw new Error(`ran out of scripted pages for "${req.containerKey}"`);
        fetchAllCallCounts[req.containerKey] = callIndex + 1;
        return page;
      },
    };

    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });
    const { store } = fakeSyncStateStore();

    const result = await runWholeSourceSweep(TENANT_ID, SOURCE, {
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instances),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
      backfillThrottle: new InMemoryBackfillThrottle(),
    });

    // ARCH: only its first page was actually fetched — the second was
    // denied by ITS OWN budget, never even reaching the connector.
    expect(fetchAllCallCounts.ARCH).toBe(1);
    // PRICING completed all three pages — wholly unaffected by ARCH's
    // exhaustion, proving the budgets are tracked independently.
    expect(fetchAllCallCounts.PRICING).toBe(3);

    // ARCH's incomplete enumeration means the whole-source delete phase is
    // suppressed (incomplete-live-set skip guard) ...
    expect(result.skipped).toBe(true);
    expect(result.containerOutcomes.get("acme-confluence:ARCH")).toBe("errored");
    expect(result.containerOutcomes.get("acme-confluence:PRICING")).toBe("ok");
    // ... but PRICING's healing upserts (all 3 pages) still landed.
    expect(documentIngest.indexDocumentCalls.map((c) => c.sourceID)).toEqual([
      "acme-confluence:arch-page-1",
      "acme-confluence:pricing-page-1",
      "acme-confluence:pricing-page-2",
      "acme-confluence:pricing-page-3",
    ]);
  });

  it("proceeds (vacuously) with zero deletes when a source has no configured containers at all", async () => {
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });
    const { store } = fakeSyncStateStore();

    const result = await runWholeSourceSweep(TENANT_ID, "github", {
      connectorRegistry: new Map(),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(twoContainerInstances()), // only configures "confluence", not "github"
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    expect(result.skipped).toBe(false);
    expect(result.deleted).toEqual([]);
  });

  it("starts the live set genuinely empty when a source has no configured containers, so every previously indexed document is deleted regardless of its sourceID", async () => {
    // With zero configured containers the sweep loop never runs, so the live
    // set must come out of `runWholeSourceSweep` truly empty — not
    // pre-seeded with anything. Assert this with an indexed ref whose id is
    // unrelated to any real container output, to prove nothing protects it
    // from being diffed as no-longer-live.
    const documentIngest = fakeDocumentIngest({
      listDocumentRefsResult: [{ sourceID: "Stryker was here" }, { sourceID: "acme-confluence:another-leftover" }],
    });
    const { store } = fakeSyncStateStore();

    const result = await runWholeSourceSweep(TENANT_ID, "github", {
      connectorRegistry: new Map(),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(twoContainerInstances()), // only configures "confluence", not "github"
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    expect(result.skipped).toBe(false);
    expect(result.deleted.slice().sort()).toEqual(["Stryker was here", "acme-confluence:another-leftover"].sort());
    expect(documentIngest.deleteDocumentCalls.map((c) => c.sourceID).sort()).toEqual(
      ["Stryker was here", "acme-confluence:another-leftover"].sort(),
    );
  });

  it("passes cadence 'sweep' through to SyncContainer so a completed sweep stamps lastSweepAt, not lastIncrementalAt", async () => {
    const singleContainerInstances: ConnectorInstanceConfig[] = [
      {
        connectorInstance: "acme-confluence",
        tenantId: TENANT_ID,
        source: SOURCE,
        defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        containers: [
          { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        ],
      },
    ];
    const connector = perContainerConnector({
      ARCH: async () => ({ events: [upsertEvent("arch-page")], cursor: "c1", hasMore: false }),
    });
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [] });
    const { store, upsertCalls } = fakeSyncStateStore();

    await runWholeSourceSweep(TENANT_ID, SOURCE, {
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(singleContainerInstances),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const archUpserts = upsertCalls.filter((c) => c.containerKey === "ARCH");
    expect(archUpserts).toHaveLength(1);
    // Sweep cadence stamps lastSweepAt on the terminal page and leaves
    // lastIncrementalAt untouched (still null — this container has never
    // completed a fetch-cadence sync) — the opposite of what a 'fetch'
    // cadence run would stamp.
    expect(archUpserts[0]?.lastSweepAt).toBe("2026-07-24T00:00:00.000Z");
    expect(archUpserts[0]?.lastIncrementalAt).toBeNull();
  });

  it("records a container whose fetchAll throws a non-ConnectorError as 'errored' and suppresses deletes for the whole source", async () => {
    const singleContainerInstances: ConnectorInstanceConfig[] = [
      {
        connectorInstance: "acme-confluence",
        tenantId: TENANT_ID,
        source: SOURCE,
        defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        containers: [
          { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        ],
      },
    ];
    // A plain Error (NOT a ConnectorError) from the connector propagates
    // straight out of SyncContainer.execute (it only intercepts
    // ConnectorError — see sync-container.ts), so this exercises
    // runWholeSourceSweep's own outer try/catch around syncContainer.execute,
    // distinct from the ConnectorError-driven non-'ok' status path covered
    // above.
    const connector = perContainerConnector({
      ARCH: async () => {
        throw new Error("boom: connector blew up, not a ConnectorError");
      },
    });
    const documentIngest = fakeDocumentIngest({ listDocumentRefsResult: [{ sourceID: "acme-confluence:stale" }] });
    const { store } = fakeSyncStateStore();

    const result = await runWholeSourceSweep(TENANT_ID, SOURCE, {
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(singleContainerInstances),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    expect(result.containerOutcomes.get("acme-confluence:ARCH")).toBe("errored");
    // With the sole contributing container erroring, the incomplete-live-set
    // skip guard must suppress the whole delete phase — not vacuously
    // proceed because no container reported an 'ok' outcome either.
    expect(result.skipped).toBe(true);
    expect(result.deleted).toEqual([]);
    expect(documentIngest.deleteDocumentCalls).toEqual([]);
  });

  // spec-manage-confluence-index.md R5: a page_subtree container's fetchAll
  // participates in the whole-source deletion sweep exactly as a `space`
  // container's does today — no special-casing. This is a source/mode-
  // agnostic module (Ground truth doc comment above `runWholeSourceSweep`),
  // so a faked `Connector` standing in for a page_subtree container (its
  // `containerKey` is a root page id, not a space key, but that distinction
  // is entirely internal to `connectors/confluence` — this module never
  // inspects it) is sufficient to exercise both R5 scenarios without a real
  // Confluence fixture (cheapest layer that can prove it, rule-testing
  // rule 9).
  describe("page_subtree container sweep-diff (R5, no special-casing)", () => {
    function pageSubtreeInstance(): ConnectorInstanceConfig[] {
      return [
        {
          connectorInstance: "acme-confluence",
          tenantId: TENANT_ID,
          source: SOURCE,
          defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
          containers: [
            {
              containerKey: "100", // the subtree's root page id
              syncIntervalMs: 900_000,
              sweepIntervalMs: 3_600_000,
              backfillMaxPagesPerHour: 60,
              contextDefaultsOverride: {},
            },
          ],
        },
      ];
    }

    it("de-indexes a page previously indexed under the root once the page is deleted outright", async () => {
      const connector = perContainerConnector({
        "100": async () => ({ events: [upsertEvent("root-page"), upsertEvent("child-1")], cursor: "c1", hasMore: false }),
      });
      const documentIngest = fakeDocumentIngest({
        listDocumentRefsResult: [
          { sourceID: "acme-confluence:root-page" },
          { sourceID: "acme-confluence:child-1" },
          { sourceID: "acme-confluence:child-2" }, // previously indexed, now deleted outright
        ],
      });
      const { store } = fakeSyncStateStore();

      const result = await runWholeSourceSweep(TENANT_ID, SOURCE, {
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore: store,
        documentIngest,
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(pageSubtreeInstance()),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
      });

      expect(result.skipped).toBe(false);
      expect(result.deleted).toEqual(["acme-confluence:child-2"]);
      expect(documentIngest.deleteDocumentCalls.map((c) => c.sourceID)).toEqual(["acme-confluence:child-2"]);
    });

    it("de-indexes a page previously indexed under the root once the page is moved to a location no longer under the root", async () => {
      // From the sweep's point of view, "moved out from under the root" is
      // indistinguishable from "deleted": either way the page is simply
      // absent from this fetchAll's live set (Decision 1's CQL clause
      // `(ancestor = root or id = root)` no longer matches it), even though
      // the page still exists elsewhere in Confluence.
      const connector = perContainerConnector({
        "100": async () => ({ events: [upsertEvent("root-page"), upsertEvent("child-1")], cursor: "c1", hasMore: false }),
      });
      const documentIngest = fakeDocumentIngest({
        listDocumentRefsResult: [
          { sourceID: "acme-confluence:root-page" },
          { sourceID: "acme-confluence:child-1" },
          { sourceID: "acme-confluence:moved-away-child" }, // still exists, moved out from under the root
        ],
      });
      const { store } = fakeSyncStateStore();

      const result = await runWholeSourceSweep(TENANT_ID, SOURCE, {
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore: store,
        documentIngest,
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(pageSubtreeInstance()),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
      });

      expect(result.skipped).toBe(false);
      expect(result.deleted).toEqual(["acme-confluence:moved-away-child"]);
      expect(documentIngest.deleteDocumentCalls.map((c) => c.sourceID)).toEqual(["acme-confluence:moved-away-child"]);
    });
  });
});
