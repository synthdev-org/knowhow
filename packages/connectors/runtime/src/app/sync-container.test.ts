// Unit tests for SyncContainer (docs/plans/plan-phase-3.md "At-least-once
// delivery + retry/backoff + ConnectorError handling"; "Sweep-diff
// deletion"). Faked Connector (via FakeConnector, the freeze-#3 harness),
// faked indexing/app ports, faked TenantResolver, faked SyncStateStore —
// per rule-testing rule 4, fakes only at ports.

import { StaticConnectorInstanceSource } from "../domain/connector-instance-source.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryBackfillThrottle } from "../domain/backfill-throttle.js";
import { ConnectorError } from "../domain/connector-error.js";
import { FakeConnector } from "../domain/fake-connector.js";
import { TRANSIENT_FAILURE_QUARANTINE_CEILING } from "../domain/retry-policy.js";
import type { ConnectorDescriptor } from "../domain/spi.js";
import { ContainerRemovedMidRunError, SyncContainer } from "./sync-container.js";
import {
  fakeDocumentIngest,
  fakeDocumentStatusStore,
  fakeSyncStateStore,
  fakeTenantResolver,
  fixedClock,
  fixedRandomSource,
  makeSyncState,
} from "./test-support.js";
import type { ConnectorInstanceConfig } from "./types.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const CONNECTOR_INSTANCE = "acme-confluence";
const CONTAINER_KEY = "ARCH";
const SOURCE = "confluence";

const DESCRIPTOR: ConnectorDescriptor = {
  source: SOURCE,
  supportsIncremental: true,
  supportsDeletionEvents: false,
  containerNoun: "space",
};

function makeInstances(overrides?: Partial<ConnectorInstanceConfig["containers"][number]>): ConnectorInstanceConfig[] {
  return [
    {
      connectorInstance: CONNECTOR_INSTANCE,
      tenantId: TENANT_ID,
      source: SOURCE,
      defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containers: [
        {
          containerKey: CONTAINER_KEY,
          syncIntervalMs: 900_000,
          sweepIntervalMs: 86_400_000,
          backfillMaxPagesPerHour: 60,
          contextDefaultsOverride: {},
          ...overrides,
        },
      ],
    },
  ];
}

describe("SyncContainer", () => {
  it("short-circuits on an unusable tenant before touching the connector or sync-state store", async () => {
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "suspended" });
    const connector = new FakeConnector({ descriptor: DESCRIPTOR });
    const { store } = fakeSyncStateStore();
    const documentIngest = fakeDocumentIngest();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver,
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(
      useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental"),
    ).rejects.toMatchObject({
      name: "TenantUnusableError",
      // The action string passed through to assertTenantUsable must name
      // the container being synced, not be dropped/blanked.
      message: `cannot sync container "${CONTAINER_KEY}": tenant "${TENANT_ID}" is suspended`,
    });

    expect(store.get).not.toHaveBeenCalled();
    expect(documentIngest.indexDocument).not.toHaveBeenCalled();
  });

  it("throws a descriptive error when no container is configured for the given connector instance", async () => {
    const connector = new FakeConnector({ descriptor: DESCRIPTOR });
    const { store } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(
      useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, "NO-SUCH-CONTAINER", "incremental"),
    ).rejects.toThrow(
      `SyncContainer: no configured container "NO-SUCH-CONTAINER" for connector instance "${CONNECTOR_INSTANCE}"`,
    );
  });

  it("throws a descriptive error when the connector instance is configured for a different tenant", async () => {
    const otherTenantId = "22222222-2222-2222-2222-222222222222";
    const connector = new FakeConnector({ descriptor: DESCRIPTOR });
    const { store } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(
      useCase.execute(otherTenantId, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental"),
    ).rejects.toThrow(
      `SyncContainer: connector instance "${CONNECTOR_INSTANCE}" is configured for tenant "${TENANT_ID}", not "${otherTenantId}"`,
    );
  });

  it("throws a descriptive error when no Connector is registered for the configured source", async () => {
    const { store } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map(), // no entry for SOURCE
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(
      useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental"),
    ).rejects.toThrow(`SyncContainer: no registered Connector for source "${SOURCE}"`);
  });

  it("rethrows a non-ConnectorError thrown by the connector unchanged, without touching sync state", async () => {
    const connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async () => {
        throw new Error("connector blew up in a way the retry policy doesn't understand");
      },
      fetchAll: async () => {
        throw new Error("not used — this is a fetchChanges test");
      },
    };
    const { store } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(
      useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental"),
    ).rejects.toThrow("connector blew up in a way the retry policy doesn't understand");

    // A non-ConnectorError is a bug/crash, not a retryable outcome — it must
    // propagate as-is, never get funnelled into the retry-policy persist path.
    expect(store.upsert).not.toHaveBeenCalled();
  });

  it("requests pages using the configured pageLimit instead of the default", async () => {
    const receivedLimits: number[] = [];
    const connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async (req: { limit: number }) => {
        receivedLimits.push(req.limit);
        return { events: [], cursor: "c1", hasMore: false };
      },
      fetchAll: async () => {
        throw new Error("not used — this is a fetchChanges test");
      },
    };
    const { store } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
      pageLimit: 7,
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(receivedLimits).toEqual([7]);
  });

  it("mode 'full' always starts a fresh (null) cursor, ignoring any cursor left over in prior sync state", async () => {
    const requestedCursors: Array<string | null> = [];
    const connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async () => {
        throw new Error("not used — this is a mode: 'full' test");
      },
      fetchAll: async (req: { cursor: string | null }) => {
        requestedCursors.push(req.cursor);
        return { events: [], cursor: "fresh-c1", hasMore: false };
      },
    };
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      cursor: "leftover-incremental-cursor",
    });
    const { store } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "full");

    expect(requestedCursors).toEqual([null]);
  });

  it("mode 'incremental' resumes from the cursor persisted in prior sync state", async () => {
    const requestedCursors: Array<string | null> = [];
    const connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async (req: { cursor: string | null }) => {
        requestedCursors.push(req.cursor);
        return { events: [], cursor: "next-c", hasMore: false };
      },
      fetchAll: async () => {
        throw new Error("not used — this is a fetchChanges test");
      },
    };
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      cursor: "resume-from-here",
    });
    const { store } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(requestedCursors).toEqual(["resume-from-here"]);
  });

  it("reports an empty qualifiedSourceIdsUpserted when a run delivers no upsert events", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [{ events: [{ type: "delete", sourceId: "gone" }], cursor: "c1", hasMore: false }],
    });
    const { store } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(outcome.status).toBe("ok");
    expect(outcome.status === "ok" && outcome.qualifiedSourceIdsUpserted).toEqual([]);
  });

  it("carries forward prior quarantined:true through a subsequent successful sync — success never un-quarantines", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [{ events: [], cursor: "c1", hasMore: false }],
    });
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      cursor: null,
      quarantined: true,
    });
    const { store, upsertCalls } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(outcome.status).toBe("ok");
    expect(upsertCalls.at(-1)?.quarantined).toBe(true);
  });

  it("delivers a page's events BEFORE persisting its cursor — a cursor-save failure never undoes delivery", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [
        {
          events: [
            {
              type: "upsert",
              document: {
                sourceId: "page-1",
                sourceUrl: "https://example.com/page-1",
                title: "Page One",
                content: "hello",
                format: "html",
                assertedAt: "2026-07-01T00:00:00.000Z",
                metadata: {},
              },
            },
          ],
          cursor: "c1",
          hasMore: false,
        },
      ],
    });
    const documentIngest = fakeDocumentIngest();
    // Sync-state upsert fails on its first (and only, for a single-page
    // sync) call — AFTER delivery must already have happened.
    const { store } = fakeSyncStateStore([], { throwOnUpsertCall: 1 });

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await expect(useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental")).rejects.toThrow(
      "scripted upsert failure",
    );

    // Delivery already happened before the cursor-save throw propagated.
    expect(documentIngest.indexDocumentCalls).toHaveLength(1);
    expect(documentIngest.indexDocumentCalls[0]?.sourceID).toBe("acme-confluence:page-1");
    // The configured container key is what container indexing policy matches on (plan-container-indexing-policy.md A10).
    expect(documentIngest.indexDocumentCalls[0]?.containerKey).toBe(CONTAINER_KEY);
  });

  it("qualifies sourceId with the connector instance for both upserts and deletes", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [
        {
          events: [
            {
              type: "upsert",
              document: {
                sourceId: "page-1",
                sourceUrl: null,
                title: null,
                content: "hi",
                format: "html",
                assertedAt: "2026-07-01T00:00:00.000Z",
                metadata: {},
              },
            },
            { type: "delete", sourceId: "page-2" },
          ],
          cursor: "c1",
          hasMore: false,
        },
      ],
    });
    const documentIngest = fakeDocumentIngest();
    const { store } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(documentIngest.indexDocumentCalls[0]?.sourceID).toBe(`${CONNECTOR_INSTANCE}:page-1`);
    expect(documentIngest.deleteDocumentCalls[0]?.sourceID).toBe(`${CONNECTOR_INSTANCE}:page-2`);
  });

  it("resolves contextDefaults from instance defaults with per-container overrides applied", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [
        {
          events: [
            {
              type: "upsert",
              document: {
                sourceId: "page-1",
                sourceUrl: null,
                title: null,
                content: "hi",
                format: "html",
                assertedAt: "2026-07-01T00:00:00.000Z",
                metadata: {},
              },
            },
          ],
          cursor: "c1",
          hasMore: false,
        },
      ],
    });
    const documentIngest = fakeDocumentIngest();
    const { store } = fakeSyncStateStore();

    const instances = makeInstances({ contextDefaultsOverride: { trustTier: 1 } });

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(instances),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(documentIngest.indexDocumentCalls[0]?.contextDefaults).toEqual({
      scopes: ["global"], // inherited from instance default (not overridden)
      trustTier: 1, // container override wins
      sensitivity: "internal", // inherited from instance default
    });
  });

  it("isolates a single document's indexDocument failure — the rest of the page still delivers, and the sync completes", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [
        {
          events: [
            {
              type: "upsert",
              document: {
                sourceId: "bad-page",
                sourceUrl: null,
                title: null,
                content: "boom",
                format: "html",
                assertedAt: "2026-07-01T00:00:00.000Z",
                metadata: {},
              },
            },
            {
              type: "upsert",
              document: {
                sourceId: "good-page",
                sourceUrl: null,
                title: null,
                content: "fine",
                format: "html",
                assertedAt: "2026-07-01T00:00:00.000Z",
                metadata: {},
              },
            },
          ],
          cursor: "c1",
          hasMore: false,
        },
      ],
    });
    const documentIngest = fakeDocumentIngest({
      indexDocumentImpl: async (input) => {
        if (input.sourceID.endsWith("bad-page")) throw new Error("malformed document");
        return { documentId: input.sourceID, chunksIndexed: 1 };
      },
    });
    const { store, upsertCalls } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(outcome.status).toBe("ok");
    // A per-document failure is surfaced on the outcome itself (not just
    // sync state) — callers like whole-source-sweep.ts need this to tell an
    // "ok but incomplete" run apart from a genuinely clean one.
    expect(outcome.status === "ok" && outcome.lastDocumentError).toContain("malformed document");
    // Both documents were attempted — the failing one didn't abort the page.
    expect(documentIngest.indexDocumentCalls.map((c) => c.sourceID)).toEqual([
      `${CONNECTOR_INSTANCE}:bad-page`,
      `${CONNECTOR_INSTANCE}:good-page`,
    ]);
    // The failure is surfaced in sync state, not silent.
    expect(upsertCalls.at(-1)?.lastError).toContain("malformed document");
    // Cursor still advances — the container sync completes.
    expect(upsertCalls.at(-1)?.cursor).toBe("c1");
  });

  it("reports per-document metrics: outcome, error class of the raw message, and a swallowed status-write failure", async () => {
    const doc = (sourceId: string) => ({
      type: "upsert" as const,
      document: { sourceId, sourceUrl: null, title: null, content: "x", format: "html" as const, assertedAt: "2026-07-01T00:00:00.000Z", metadata: {} },
    });
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [{ events: [doc("hot"), doc("bad"), doc("good")], cursor: "c1", hasMore: false }],
    });
    const calls: unknown[][] = [];
    const useCase = new SyncContainer({
      // Confluence records every attempt; the first recordAttempt (the "hot" failure) throws and is swallowed.
      documentStatusStore: fakeDocumentStatusStore({ throwOnRecordAttemptCall: 1 }).store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: fakeSyncStateStore().store,
      documentIngest: fakeDocumentIngest({
        indexDocumentImpl: async (input) => {
          if (input.sourceID.endsWith("hot")) throw new Error("Entity failed to be updated: 3");
          if (input.sourceID.endsWith("bad")) throw new Error("malformed document");
          return { documentId: input.sourceID, chunksIndexed: 1 };
        },
      }),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
      metrics: {
        syncRun: () => {},
        sweep: () => {},
        sweepDeleted: () => {},
        document: (...a) => void calls.push(["document", ...a]),
        documentFailure: (...a) => void calls.push(["failure", ...a]),
        documentStatusWriteFailure: (...a) => void calls.push(["statusWrite", ...a]),
      },
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(calls).toEqual([
      ["document", SOURCE, "failed"],
      ["failure", SOURCE, "transient"],
      ["statusWrite", SOURCE, "record"],
      ["document", SOURCE, "failed"],
      ["failure", SOURCE, "persistent"],
      ["document", SOURCE, "delivered"],
    ]);
  });

  it("reports a swallowed status-clear failure (a successful delete) without failing the run", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [{ events: [{ type: "delete", sourceId: "gone" }], cursor: "c1", hasMore: false }],
    });
    const { store } = fakeDocumentStatusStore();
    store.recordSuccessIfFailing = vi.fn().mockRejectedValue(new Error("status db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const calls: unknown[][] = [];
    const useCase = new SyncContainer({
      documentStatusStore: store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: fakeSyncStateStore().store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
      metrics: {
        syncRun: () => {},
        sweep: () => {},
        sweepDeleted: () => {},
        document: (...a) => void calls.push(["document", ...a]),
        documentStatusWriteFailure: (...a) => void calls.push(["statusWrite", ...a]),
      },
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(calls).toEqual([
      ["statusWrite", SOURCE, "clear"],
      ["document", SOURCE, "delivered"],
    ]);
  });

  it.each([
    ["auth" as const, "quarantined" as const],
    ["permanent" as const, "quarantined" as const],
    ["rate_limited" as const, "rescheduled" as const],
    ["transient" as const, "retrying" as const],
  ])("dispatches a thrown ConnectorError of kind '%s' to the '%s' retry-policy outcome", async (kind, expectedStatus) => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [{ throws: new ConnectorError(kind, `boom: ${kind}`, kind === "rate_limited" ? { retryAfterSeconds: 30 } : undefined) }],
    });
    const { store, upsertCalls } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(outcome.status).toBe(expectedStatus);
    const persisted = upsertCalls.at(-1);
    expect(persisted?.quarantined).toBe(kind === "auth" || kind === "permanent");
    if (kind === "rate_limited") {
      expect(persisted?.consecutiveFailures).toBe(0); // rate_limited is scheduling noise, not a failure signal
    } else {
      expect(persisted?.consecutiveFailures).toBe(1);
    }
    // A quarantined outcome never gets a scheduled retry; every other
    // outcome does (retry-policy.ts's computeNextAttemptDelayMs).
    if (kind === "auth" || kind === "permanent") {
      expect(persisted?.nextAttemptAt).toBeNull();
    } else {
      expect(persisted?.nextAttemptAt).not.toBeNull();
      expect(new Date(persisted!.nextAttemptAt!).getTime()).toBeGreaterThan(
        new Date("2026-07-24T00:00:00.000Z").getTime(),
      );
    }
  });

  it("persists nextAttemptAt as clock.now() + computeNextAttemptDelayMs's delay on a ConnectorError, using the injected randomSource for jitter", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [{ throws: new ConnectorError("transient", "boom") }],
    });
    const { store, upsertCalls } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      // 0.5 -> applyJitter's "no jitter" midpoint -> exactly RETRY_BACKOFF_BASE_MS
      // for the first ('transient', consecutiveFailures: 1) failure.
      randomSource: fixedRandomSource(0.5),
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    const persisted = upsertCalls.at(-1);
    expect(persisted?.nextAttemptAt).toBe(new Date("2026-07-24T00:00:30.000Z").toISOString());
  });

  it("persists consecutiveReschedules incremented from prior state on a ConnectorError outcome, distinct from and independent of consecutiveFailures", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [{ throws: new ConnectorError("rate_limited", "slow down") }], // no retryAfterSeconds hint
    });
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      consecutiveFailures: 4,
      consecutiveReschedules: 2,
    });
    const { store, upsertCalls } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    const persisted = upsertCalls.at(-1);
    // rate_limited never moves consecutiveFailures ...
    expect(persisted?.consecutiveFailures).toBe(4);
    // ... but consecutiveReschedules still escalates, since it tracks every
    // auto-retried outcome regardless of ConnectorErrorKind (the fix for the
    // frozen-cadence bug: a hint-less rate_limited must still back off
    // further over repeated occurrences).
    expect(persisted?.consecutiveReschedules).toBe(3);
  });

  it("escalates nextAttemptAt across repeated hint-less rate_limited ConnectorErrors via consecutiveReschedules, end to end through SyncContainer", async () => {
    const connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async () => {
        throw new ConnectorError("rate_limited", "slow down, no hint");
      },
      fetchAll: async () => {
        throw new Error("not used — this is a fetchChanges test");
      },
    };
    const { store, upsertCalls } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(), // 0.5 -> no jitter, exact base-delay multiples
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");
    const firstDelayMs =
      new Date(upsertCalls.at(-1)!.nextAttemptAt!).getTime() - new Date("2026-07-24T00:00:00.000Z").getTime();

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");
    const secondDelayMs =
      new Date(upsertCalls.at(-1)!.nextAttemptAt!).getTime() - new Date("2026-07-24T00:00:00.000Z").getTime();

    // consecutiveFailures never moved (rate_limited is scheduling noise) ...
    expect(upsertCalls.at(-1)?.consecutiveFailures).toBe(0);
    // ... but the delay still doubled between the first and second hint-less
    // rate_limited outcome, via consecutiveReschedules.
    expect(secondDelayMs).toBe(firstDelayMs * 2);
  });

  it("resets consecutiveReschedules to 0 on a successful sync, even for a container with pending reschedules", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [{ events: [], cursor: "c1", hasMore: false }],
    });
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      consecutiveReschedules: 5,
    });
    const { store, upsertCalls } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(outcome.status).toBe("ok");
    expect(upsertCalls.at(-1)?.consecutiveReschedules).toBe(0);
  });

  it("clears nextAttemptAt back to null on a successful sync, even for a container with a pending backoff", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [{ events: [], cursor: "c1", hasMore: false }],
    });
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      nextAttemptAt: "2026-07-24T00:05:00.000Z",
    });
    const { store, upsertCalls } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(outcome.status).toBe("ok");
    expect(upsertCalls.at(-1)?.nextAttemptAt).toBeNull();
  });

  it("carries forward prior cursor/lastIncrementalAt/lastSweepAt unchanged when persisting a ConnectorError outcome", async () => {
    // A plain object (not FakeConnector) — the request resumes from
    // priorState.cursor ("prior-cursor"), which FakeConnector's cursor-keyed
    // script can't express a throw for as its very first step.
    const connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async () => {
        throw new ConnectorError("transient", "boom");
      },
      fetchAll: async () => {
        throw new Error("not used — this is a fetchChanges test");
      },
    };
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      cursor: "prior-cursor",
      lastIncrementalAt: "2026-01-01T00:00:00.000Z",
      lastSweepAt: "2026-01-02T00:00:00.000Z",
    });
    const { store, upsertCalls } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(outcome.status).toBe("retrying");
    const persisted = upsertCalls.at(-1);
    expect(persisted?.cursor).toBe("prior-cursor");
    expect(persisted?.lastIncrementalAt).toBe("2026-01-01T00:00:00.000Z");
    expect(persisted?.lastSweepAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("persists the last successfully-delivered page's cursor, not the pre-run priorState cursor, when a later page throws a ConnectorError", async () => {
    // Two pages succeed and get durably persisted (page-1-cursor, then
    // page-2-cursor), then the third page throws. The ConnectorError catch
    // branch must NOT roll the persisted cursor back to the pre-run
    // priorState.cursor (null — a from-scratch resume) — that would
    // silently discard the two pages of already-delivered progress and
    // cause the next attempt to redeliver them (the bug this test guards
    // against). FakeConnector's cursor-keyed script always starts its first
    // step at request cursor `null` (fake-connector.ts module doc), so
    // priorState.cursor must be null here for the request chain to line up.
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [
        { events: [], cursor: "page-1-cursor", hasMore: true },
        { events: [], cursor: "page-2-cursor", hasMore: true },
        { throws: new ConnectorError("transient", "boom on page 3") },
      ],
    });
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      cursor: null,
    });
    const { store, upsertCalls } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(outcome.status).toBe("retrying");
    // The two successful pages' cursors were persisted as the loop went,
    // followed by the ConnectorError catch branch's own persist — which
    // must carry forward the last-persisted page cursor, not roll back to
    // the stale pre-run priorState.cursor (null).
    expect(upsertCalls.map((c) => c.cursor)).toEqual(["page-1-cursor", "page-2-cursor", "page-2-cursor"]);
  });

  it("keeps the prior incremental watermark — not the mid-enumeration offset — when a sweep-mode ('full') run delivers pages and then errors", async () => {
    // Regression (watermark clobber): a sweep's fetchAll cursors are
    // mid-enumeration positions (offset into a from-scratch listing), not
    // incremental watermarks. When the sweep is interrupted by a
    // ConnectorError, persisting that offset would overwrite the container's
    // watermark and turn the next fetch-cadence run into a near-total
    // re-enumeration (re-embedding/re-enriching almost the whole source).
    // The sweep loses nothing by restoring the watermark: 'full' mode always
    // restarts from a null cursor anyway.
    const connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async () => {
        throw new Error("not used — this is a mode: 'full' sweep test");
      },
      fetchAll: async (req: { cursor: string | null }) => {
        if (req.cursor === null) return { events: [], cursor: "full-offset-100", hasMore: true };
        throw new ConnectorError("transient", "boom mid-sweep");
      },
    };
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      cursor: "incremental-watermark",
      lastIncrementalAt: "2026-07-01T00:00:00.000Z",
    });
    const { store, upsertCalls } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "full", { cadence: "sweep" });

    expect(outcome.status).toBe("retrying");
    // Neither the non-terminal page's persist nor the error persist ever
    // writes the mid-sweep offset: the watermark is intact at every step
    // (a crash after page 1 must not clobber it either).
    expect(upsertCalls.map((c) => c.cursor)).toEqual(["incremental-watermark", "incremental-watermark"]);
    const persisted = await store.get(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);
    expect(persisted?.cursor).toBe("incremental-watermark");
  });

  it("does not quarantine a container that makes progress every run before erroring, even across more runs than the quarantine ceiling", async () => {
    // Regression (progressing container quarantined): an incremental
    // container with a large/growing backlog can advance its cursor every
    // run yet never reach the terminal page. Its per-run failures must not
    // accumulate toward TRANSIENT_FAILURE_QUARANTINE_CEILING — the
    // transition restarts the streak whenever the failing run delivered
    // pages first, so only genuinely stuck containers (no page fetched at
    // all) march to quarantine.
    let fetchCount = 0;
    const connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: async () => {
        fetchCount += 1;
        // Odd calls: a successful page (cursor advances). Even calls: a
        // transient error — i.e. every run is "one page of progress, then
        // an error before the terminal page".
        if (fetchCount % 2 === 1) {
          return { events: [], cursor: `progress-${fetchCount}`, hasMore: true };
        }
        throw new ConnectorError("transient", "backlog too deep, timed out");
      },
      fetchAll: async () => {
        throw new Error("not used — this is a fetchChanges test");
      },
    };
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      cursor: "start",
    });
    const { store } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const runs = TRANSIENT_FAILURE_QUARANTINE_CEILING + 2;
    for (let i = 0; i < runs; i += 1) {
      const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");
      expect(outcome.status).toBe("retrying"); // never "quarantined"
    }

    const persisted = await store.get(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);
    expect(persisted?.quarantined).toBe(false);
    // Each progressing run counts as the FIRST failure of a fresh streak,
    // so the counter never climbs toward the ceiling...
    expect(persisted?.consecutiveFailures).toBe(1);
    // ...and the cursor really did advance run over run (the progress is
    // genuine cross-run progress, not a stuck container retrying in place).
    expect(persisted?.cursor).toBe(`progress-${runs * 2 - 1}`);
  });

  it("quarantines a transient error once consecutiveFailures reaches the ceiling", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [{ throws: new ConnectorError("transient", "still failing") }],
    });
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      // A container that has never once succeeded still has cursor: null —
      // every attempt so far has been a from-scratch request.
      cursor: null,
      consecutiveFailures: TRANSIENT_FAILURE_QUARANTINE_CEILING - 1,
    });
    const { store, upsertCalls } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(outcome.status).toBe("quarantined");
    expect(upsertCalls.at(-1)?.consecutiveFailures).toBe(TRANSIENT_FAILURE_QUARANTINE_CEILING);
    expect(upsertCalls.at(-1)?.quarantined).toBe(true);
  });

  it("pages through fetchChanges until hasMore is false, persisting each page's cursor as it goes", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchChanges: [
        { events: [], cursor: "page-1-cursor", hasMore: true },
        { events: [], cursor: "page-2-cursor", hasMore: false },
      ],
    });
    // Seeded pre-run failure count, to observe WHERE the reset happens.
    const priorState = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      cursor: null,
      consecutiveFailures: 3,
    });
    const { store, upsertCalls } = fakeSyncStateStore([priorState]);

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

    expect(outcome.status).toBe("ok");
    expect(upsertCalls.map((c) => c.cursor)).toEqual(["page-1-cursor", "page-2-cursor"]);
    // On the SUCCESS path, consecutiveFailures resets to 0 only on the
    // TERMINAL page — non-terminal pages carry the pre-run value forward.
    // (Mid-run progress still counts toward health, but through the
    // connector-error transition's progress-aware reset — see the
    // "does not quarantine a container that makes progress" test below —
    // not by zeroing counters page-by-page here.)
    expect(upsertCalls[0]?.consecutiveFailures).toBe(3);
    expect(upsertCalls[1]?.consecutiveFailures).toBe(0);
    // Only the terminal page stamps lastIncrementalAt (cadence: 'fetch').
    expect(upsertCalls[0]?.lastIncrementalAt).toBeNull();
    expect(upsertCalls[1]?.lastIncrementalAt).toBe("2026-07-24T00:00:00.000Z");
    // cadence is 'fetch', not 'sweep' — lastSweepAt must stay null even on
    // the terminal page, never stamped alongside lastIncrementalAt.
    expect(upsertCalls[0]?.lastSweepAt).toBeNull();
    expect(upsertCalls[1]?.lastSweepAt).toBeNull();
  });

  it("stamps lastSweepAt instead of lastIncrementalAt when run with cadence: 'sweep'", async () => {
    const connector = new FakeConnector({
      descriptor: DESCRIPTOR,
      fetchAll: [{ events: [], cursor: "c1", hasMore: false }],
    });
    const { store, upsertCalls } = fakeSyncStateStore();

    const useCase = new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([[SOURCE, connector]]),
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource(makeInstances()),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "full", { cadence: "sweep" });

    expect(upsertCalls.at(-1)?.lastSweepAt).toBe("2026-07-24T00:00:00.000Z");
    expect(upsertCalls.at(-1)?.lastIncrementalAt).toBeNull();
  });

  describe("backfill page-rate throttle (mode: 'full' only)", () => {
    it("stops paging and reports 'rescheduled' once the container's per-hour page budget is exhausted, without calling the connector again", async () => {
      const fetchAllCalls: string[] = [];
      const connector = {
        descriptor: DESCRIPTOR,
        fetchChanges: async () => {
          throw new Error("not used — this is a mode: 'full' test");
        },
        fetchAll: async (req: { cursor: string | null }) => {
          fetchAllCalls.push(req.cursor ?? "null");
          // Three pages available; the budget below allows only two.
          if (req.cursor === null) return { events: [], cursor: "page-1", hasMore: true };
          if (req.cursor === "page-1") return { events: [], cursor: "page-2", hasMore: true };
          return { events: [], cursor: "page-3", hasMore: false };
        },
      };
      const priorState = makeSyncState({
        tenantId: TENANT_ID,
        connectorInstance: CONNECTOR_INSTANCE,
        containerKey: CONTAINER_KEY,
        cursor: null,
        lastIncrementalAt: "2026-01-01T00:00:00.000Z",
        lastSweepAt: "2026-01-02T00:00:00.000Z",
        // NOTE: `quarantined: true` + a non-null `nextAttemptAt` is a state
        // the write path never produces together (sync-state.ts documents
        // `nextAttemptAt` as always null once quarantined — an invariant now
        // enforced by construction in nextSyncState). It's deliberately
        // synthesized here — not a realistic prior state — to prove the
        // throttle-exhausted persist both carries the quarantined flag
        // through unchanged AND repairs the violating pairing (see the
        // nextAttemptAt assertion below). Don't read this as an example of
        // a state the system would organically reach.
        quarantined: true,
        nextAttemptAt: "2026-01-03T00:00:00.000Z",
      });
      const { store, upsertCalls } = fakeSyncStateStore([priorState]);
      const backfillThrottle = new InMemoryBackfillThrottle();

      const useCase = new SyncContainer({
        documentStatusStore: fakeDocumentStatusStore().store,
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore: store,
        documentIngest: fakeDocumentIngest(),
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(makeInstances({ backfillMaxPagesPerHour: 2 })),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
        backfillThrottle,
      });

      const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "full");

      // Only the two budgeted pages were actually fetched — the third was
      // denied before the connector was ever called for it.
      expect(fetchAllCalls).toEqual(["null", "page-1"]);
      expect(outcome.status).toBe("rescheduled");
      // Exact message text — both halves of the concatenated template
      // literal, not just the first.
      expect(outcome.status === "rescheduled" && outcome.lastError).toBe(
        `SyncContainer: backfill page budget exhausted for container "${CONTAINER_KEY}" (limit 2 pages/hour) — resuming on a later attempt`,
      );
      // Budget exhaustion carries the prior quarantined flag through
      // unchanged — it's scheduling noise, not a failure, but also not an
      // un-quarantine event either.
      expect(upsertCalls.at(-1)?.quarantined).toBe(true);
      expect(upsertCalls.at(-1)?.consecutiveFailures).toBe(0);
      // mode: 'full' never reads its resume point from the persisted cursor (a throttled pass resumes from SyncContainer.fullRunResume), regardless of
      // what gets persisted here (SyncContainer.execute's `let cursor =
      // mode === "full" ? null : ...`), so the mid-run progress cursor
      // ("page-2") is never actually read back to resume anything — the
      // prior row's cursor (null here) is restored instead, exactly like
      // the connector-error branch's cursor-survival rule
      // (sync-state-transition.ts's `survivingCursor`).
      expect(upsertCalls.at(-1)?.cursor).toBeNull();
      // No new page was fetched this iteration — the prior run's
      // lastIncrementalAt/lastSweepAt carry forward unchanged, not nulled.
      expect(upsertCalls.at(-1)?.lastIncrementalAt).toBe("2026-01-01T00:00:00.000Z");
      expect(upsertCalls.at(-1)?.lastSweepAt).toBe("2026-01-02T00:00:00.000Z");
      // SEMANTICS CHANGE (was: carried "2026-01-03T00:00:00.000Z" forward):
      // a pending backoff would ordinarily carry forward too — budget
      // exhaustion is scheduling noise, not a retry-policy outcome — but the
      // synthesized prior row above pairs it with quarantined:true, and the
      // centralized transition (nextSyncState) enforces the documented
      // quarantined => nextAttemptAt === null invariant by construction on
      // EVERY write, repairing the violating pairing instead of propagating
      // it. (For a non-quarantined prior row the pending backoff still
      // carries through unchanged — pinned by the transition's own unit
      // tests in sync-state-transition.test.ts.)
      expect(upsertCalls.at(-1)?.nextAttemptAt).toBeNull();
    });

    describe("resuming a budget-throttled full run", () => {
      const upsert = (id: string) => ({
        type: "upsert" as const,
        document: { sourceId: id, sourceUrl: null, title: null, content: id, format: "html" as const, assertedAt: "2026-07-01T00:00:00.000Z", metadata: {} },
      });
      // Three pages: a-> b-> c. A scripted throttle allows `allow` pages per execute().
      function setup(allowPerRun: number[]) {
        const requestedCursors: Array<string | null> = [];
        const connector = {
          descriptor: DESCRIPTOR,
          fetchChanges: async () => {
            throw new Error("not used");
          },
          fetchAll: async (req: { cursor: string | null }) => {
            requestedCursors.push(req.cursor);
            if (req.cursor === null) return { events: [upsert("a")], cursor: "p1", hasMore: true };
            if (req.cursor === "p1") return { events: [upsert("b")], cursor: "p2", hasMore: true };
            return { events: [upsert("c")], cursor: "p3", hasMore: false };
          },
        };
        let left = allowPerRun.shift() ?? 0;
        const backfillThrottle = {
          tryConsumePage: () => {
            if (left > 0) {
              left -= 1;
              return true;
            }
            return false;
          },
        };
        const useCase = new SyncContainer({
          documentStatusStore: fakeDocumentStatusStore().store,
          connectorRegistry: new Map([[SOURCE, connector]]),
          syncStateStore: fakeSyncStateStore().store,
          documentIngest: fakeDocumentIngest(),
          tenantResolver: fakeTenantResolver(),
          instanceSource: new StaticConnectorInstanceSource(makeInstances()),
          clock: fixedClock("2026-07-24T00:00:00.000Z"),
          randomSource: fixedRandomSource(),
          backfillThrottle,
        });
        const run = () => useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "full");
        return { run, requestedCursors, grant: (n: number) => (left = n) };
      }

      it("resumes from the page after the last one delivered instead of restarting at page 0", async () => {
        const { run, requestedCursors, grant } = setup([1]);
        await run(); // budget 1: delivers page 0, denied before page 1
        grant(5);
        await run();

        expect(requestedCursors).toEqual([null, "p1", "p2"]);
      });

      it("reports the source ids from BEFORE and after the resume, so the sweep never deletes the earlier pages' documents", async () => {
        const { run, grant } = setup([1]);
        await run();
        grant(5);
        const outcome = await run();

        expect(outcome.status === "ok" && [...outcome.qualifiedSourceIdsUpserted].sort()).toEqual([
          `${CONNECTOR_INSTANCE}:a`,
          `${CONNECTOR_INSTANCE}:b`,
          `${CONNECTOR_INSTANCE}:c`,
        ]);
      });

      it("restarts at page 0 when the throttled pass is too old to trust for the sweep's delete diff", async () => {
        let nowIso = "2026-07-24T00:00:00.000Z";
        const requestedCursors: Array<string | null> = [];
        let allow = 1;
        const useCase = new SyncContainer({
          documentStatusStore: fakeDocumentStatusStore().store,
          connectorRegistry: new Map([
            [
              SOURCE,
              {
                descriptor: DESCRIPTOR,
                fetchChanges: async () => {
                  throw new Error("not used");
                },
                fetchAll: async (req: { cursor: string | null }) => {
                  requestedCursors.push(req.cursor);
                  return { events: [], cursor: "p1", hasMore: true };
                },
              },
            ],
          ]),
          syncStateStore: fakeSyncStateStore().store,
          documentIngest: fakeDocumentIngest(),
          tenantResolver: fakeTenantResolver(),
          instanceSource: new StaticConnectorInstanceSource(makeInstances()),
          clock: { now: () => new Date(nowIso) },
          randomSource: fixedRandomSource(),
          backfillThrottle: { tryConsumePage: () => allow-- > 0 },
        });

        await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "full");
        nowIso = "2026-07-24T12:00:01.000Z"; // just past the 12h limit
        allow = 1;
        await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "full");

        expect(requestedCursors).toEqual([null, null]);
      });

      it("starts from page 0 again after a completed pass — a finished run leaves nothing to resume", async () => {
        const { run, requestedCursors, grant } = setup([5]);
        await run();
        grant(5);
        await run();

        expect(requestedCursors).toEqual([null, "p1", "p2", null, "p1", "p2"]);
      });
    });

    it("does not resurrect a stale pre-run nextAttemptAt when the budget is exhausted AFTER an earlier page in the same run already cleared it", async () => {
      const fetchAllCalls: string[] = [];
      const connector = {
        descriptor: DESCRIPTOR,
        fetchChanges: async () => {
          throw new Error("not used — this is a mode: 'full' test");
        },
        fetchAll: async (req: { cursor: string | null }) => {
          fetchAllCalls.push(req.cursor ?? "null");
          // Two pages available; the budget below allows only one — so the
          // first page's success write happens BEFORE the throttle denies
          // the second page and the budget-exhausted branch persists.
          if (req.cursor === null) return { events: [], cursor: "page-1", hasMore: true };
          return { events: [], cursor: "page-2", hasMore: false };
        },
      };
      // A REALISTIC (non-quarantined) prior row with a pending backoff still
      // in the future — unlike the synthesized quarantined:true row in the
      // test above, this is a state the system organically reaches (a
      // container that previously hit a ConnectorError and was scheduled a
      // future retry).
      const priorState = makeSyncState({
        tenantId: TENANT_ID,
        connectorInstance: CONNECTOR_INSTANCE,
        containerKey: CONTAINER_KEY,
        cursor: null,
        quarantined: false,
        nextAttemptAt: "2026-08-01T00:00:00.000Z",
      });
      const { store, upsertCalls } = fakeSyncStateStore([priorState]);
      const backfillThrottle = new InMemoryBackfillThrottle();

      const useCase = new SyncContainer({
        documentStatusStore: fakeDocumentStatusStore().store,
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore: store,
        documentIngest: fakeDocumentIngest(),
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(makeInstances({ backfillMaxPagesPerHour: 1 })),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
        backfillThrottle,
      });

      const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "full");

      expect(fetchAllCalls).toEqual(["null"]);
      expect(outcome.status).toBe("rescheduled");
      // The first page's success write (mid-run, non-terminal) already
      // cleared nextAttemptAt to null per page-success's own rule ("a
      // successful page always clears any pending backoff"). The
      // budget-exhausted write that follows must carry THAT forward, not
      // resurrect the original pre-run "2026-08-01T00:00:00.000Z".
      expect(upsertCalls.at(-1)?.nextAttemptAt).toBeNull();
    });

    it("persists a null lastIncrementalAt/lastSweepAt and quarantined:false when the budget is exhausted on a container's very first attempt (no prior sync state)", async () => {
      const connector = {
        descriptor: DESCRIPTOR,
        fetchChanges: async () => {
          throw new Error("not used — this is a mode: 'full' test");
        },
        fetchAll: async () => {
          throw new Error("should never be called — the budget denies the very first page");
        },
      };
      // No prior row for this (tenant, instance, container) — this is the
      // container's first-ever sync attempt, so `priorState` is null. Optional
      // chaining on every `priorState?.x` read must hold up against a null
      // priorState, not just against falsy field values.
      const { store, upsertCalls } = fakeSyncStateStore();
      const backfillThrottle = new InMemoryBackfillThrottle();

      const useCase = new SyncContainer({
        documentStatusStore: fakeDocumentStatusStore().store,
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore: store,
        documentIngest: fakeDocumentIngest(),
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(makeInstances({ backfillMaxPagesPerHour: 0 })),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
        backfillThrottle,
      });

      const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "full");

      expect(outcome.status).toBe("rescheduled");
      const persisted = upsertCalls.at(-1);
      expect(persisted?.cursor).toBeNull();
      expect(persisted?.lastIncrementalAt).toBeNull();
      expect(persisted?.lastSweepAt).toBeNull();
      expect(persisted?.quarantined).toBe(false);
      // No prior state at all — nextAttemptAt must also default to null via
      // priorState?.nextAttemptAt ?? null, not throw or be omitted.
      expect(persisted?.nextAttemptAt).toBeNull();
    });

    it("never consults the throttle for mode: 'incremental' — fetchChanges traffic is bounded by sync_interval, not the backfill budget", async () => {
      const connector = new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [
          { events: [], cursor: "page-1", hasMore: true },
          { events: [], cursor: "page-2", hasMore: true },
          { events: [], cursor: "page-3", hasMore: false },
        ],
      });
      const { store } = fakeSyncStateStore();
      // A budget of 1 page/hour would deny pages 2 and 3 if it were
      // (incorrectly) consulted for an incremental sync.
      const backfillThrottle = new InMemoryBackfillThrottle();

      const useCase = new SyncContainer({
        documentStatusStore: fakeDocumentStatusStore().store,
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore: store,
        documentIngest: fakeDocumentIngest(),
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(makeInstances({ backfillMaxPagesPerHour: 1 })),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
        backfillThrottle,
      });

      const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

      expect(outcome.status).toBe("ok");
    });
  });

  // docs/specs/spec-manage-confluence-index.md Decision 2;
  // docs/plans/plan-manage-confluence-index.md WP2 — the new, Confluence-
  // gated `connector_document_status` write.
  describe("per-document status tracking (WP2)", () => {
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      consoleErrorSpy.mockRestore();
    });

    function upsertEventWithSpace(sourceId: string, spaceKey: string, title: string | null = "A page") {
      return {
        type: "upsert" as const,
        document: {
          sourceId,
          sourceUrl: null,
          title,
          content: "content",
          format: "html" as const,
          assertedAt: "2026-07-01T00:00:00.000Z",
          metadata: { spaceKey },
        },
      };
    }

    it("writes a connector_document_status row for a successful Confluence upsert, keyed by the QUALIFIED sourceId", async () => {
      const connector = new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [{ events: [upsertEventWithSpace("page-1", "ARCH")], cursor: "c1", hasMore: false }],
      });
      const { store: syncStateStore } = fakeSyncStateStore();
      const { store: documentStatusStore, rows } = fakeDocumentStatusStore();

      const useCase = new SyncContainer({
        documentStatusStore,
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore,
        documentIngest: fakeDocumentIngest(),
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(makeInstances()),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
      });

      await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

      const qualifiedId = `${CONNECTOR_INSTANCE}:page-1`;
      const row = [...rows.values()].find((r) => r.sourceId === qualifiedId);
      expect(row).toBeDefined();
      expect(row).toMatchObject({
        tenantId: TENANT_ID,
        source: SOURCE,
        sourceId: qualifiedId,
        containerKey: CONTAINER_KEY,
        spaceKey: "ARCH",
        title: "A page",
        lastAttemptedAt: "2026-07-24T00:00:00.000Z",
        lastSuccessAt: "2026-07-24T00:00:00.000Z",
        lastError: null,
      });
    });

    it("writes a connector_document_status row for a FAILED Confluence upsert, leaving lastSuccessAt unset", async () => {
      const connector = new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [{ events: [upsertEventWithSpace("page-1", "ARCH")], cursor: "c1", hasMore: false }],
      });
      const { store: syncStateStore } = fakeSyncStateStore();
      const { store: documentStatusStore, rows } = fakeDocumentStatusStore();
      const documentIngest = fakeDocumentIngest({
        indexDocumentImpl: async () => {
          throw new Error("indexing exploded");
        },
      });

      const useCase = new SyncContainer({
        documentStatusStore,
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore,
        documentIngest,
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(makeInstances()),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
      });

      await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

      const qualifiedId = `${CONNECTOR_INSTANCE}:page-1`;
      const row = rows.get(`${TENANT_ID}|${SOURCE}|${qualifiedId}`);
      expect(row).toMatchObject({
        containerKey: CONTAINER_KEY,
        spaceKey: "ARCH",
        lastAttemptedAt: "2026-07-24T00:00:00.000Z",
        lastSuccessAt: null,
        lastError: "indexing exploded",
      });
    });

    it("overwrites containerKey to the most recently attempting container, while spaceKey stays the page's own space regardless of which container attempted it", async () => {
      const otherContainerKey = "PRICING";
      const instances: ConnectorInstanceConfig[] = [
        {
          connectorInstance: CONNECTOR_INSTANCE,
          tenantId: TENANT_ID,
          source: SOURCE,
          defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
          containers: [
            {
              containerKey: CONTAINER_KEY,
              syncIntervalMs: 900_000,
              sweepIntervalMs: 86_400_000,
              backfillMaxPagesPerHour: 60,
              contextDefaultsOverride: {},
            },
            {
              containerKey: otherContainerKey,
              syncIntervalMs: 900_000,
              sweepIntervalMs: 86_400_000,
              backfillMaxPagesPerHour: 60,
              contextDefaultsOverride: {},
            },
          ],
        },
      ];

      const { store: documentStatusStore, rows } = fakeDocumentStatusStore();
      const { store: syncStateStore } = fakeSyncStateStore();

      // First attempt via CONTAINER_KEY ("ARCH") — a space-mode container.
      const firstConnector = new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [{ events: [upsertEventWithSpace("page-1", "ARCH")], cursor: "c1", hasMore: false }],
      });
      const firstUseCase = new SyncContainer({
        documentStatusStore,
        connectorRegistry: new Map([[SOURCE, firstConnector]]),
        syncStateStore,
        documentIngest: fakeDocumentIngest(),
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(instances),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
      });
      await firstUseCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

      // Second attempt, same document, via a DIFFERENT container (e.g. a
      // page_subtree container that also happens to cover this page) — the
      // page's own space (from the payload) is unchanged, but containerKey
      // must now reflect the most recent attempting container (R4).
      const secondConnector = new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [{ events: [upsertEventWithSpace("page-1", "ARCH")], cursor: "c1", hasMore: false }],
      });
      const secondUseCase = new SyncContainer({
        documentStatusStore,
        connectorRegistry: new Map([[SOURCE, secondConnector]]),
        syncStateStore,
        documentIngest: fakeDocumentIngest(),
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(instances),
        clock: fixedClock("2026-07-24T01:00:00.000Z"),
        randomSource: fixedRandomSource(),
      });
      await secondUseCase.execute(TENANT_ID, CONNECTOR_INSTANCE, otherContainerKey, "incremental");

      const qualifiedId = `${CONNECTOR_INSTANCE}:page-1`;
      const row = rows.get(`${TENANT_ID}|${SOURCE}|${qualifiedId}`);
      expect(row?.containerKey).toBe(otherContainerKey);
      expect(row?.spaceKey).toBe("ARCH");
      // Exactly one row for this document — the dedup R4 relies on.
      expect([...rows.values()].filter((r) => r.sourceId === qualifiedId)).toHaveLength(1);
    });

    it("writes NO connector_document_status row for a non-Confluence source's delivery", async () => {
      const OTHER_SOURCE = "github";
      const otherDescriptor: ConnectorDescriptor = {
        source: OTHER_SOURCE,
        supportsIncremental: true,
        supportsDeletionEvents: false,
        containerNoun: "repository",
      };
      const connector = new FakeConnector({
        descriptor: otherDescriptor,
        fetchChanges: [{ events: [upsertEventWithSpace("page-1", "ARCH")], cursor: "c1", hasMore: false }],
      });
      const instances: ConnectorInstanceConfig[] = [
        {
          connectorInstance: CONNECTOR_INSTANCE,
          tenantId: TENANT_ID,
          source: OTHER_SOURCE,
          defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
          containers: [
            {
              containerKey: CONTAINER_KEY,
              syncIntervalMs: 900_000,
              sweepIntervalMs: 86_400_000,
              backfillMaxPagesPerHour: 60,
              contextDefaultsOverride: {},
            },
          ],
        },
      ];
      const { store: documentStatusStore, rows } = fakeDocumentStatusStore();
      const { store: syncStateStore } = fakeSyncStateStore();

      const useCase = new SyncContainer({
        documentStatusStore,
        connectorRegistry: new Map([[OTHER_SOURCE, connector]]),
        syncStateStore,
        documentIngest: fakeDocumentIngest(),
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(instances),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
      });

      const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

      expect(outcome.status).toBe("ok");
      expect(rows.size).toBe(0);
    });

    describe("failure-only tracking for a non-Confluence source (spec-connector-health.md diagnostic amendment)", () => {
      const OTHER_SOURCE = "github";

      function githubRun(options: { failIds: Set<string>; events: string[]; documentStatusStore: ReturnType<typeof fakeDocumentStatusStore>["store"]; syncStateStore: ReturnType<typeof fakeSyncStateStore>["store"] }) {
        const connector = new FakeConnector({
          descriptor: { source: OTHER_SOURCE, supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "repository" },
          fetchChanges: [{ events: options.events.map((id) => upsertEventWithSpace(id, "ARCH")), cursor: "c1", hasMore: false }],
        });
        const instances: ConnectorInstanceConfig[] = [
          {
            connectorInstance: CONNECTOR_INSTANCE,
            tenantId: TENANT_ID,
            source: OTHER_SOURCE,
            defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
            containers: [
              { containerKey: CONTAINER_KEY, syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
            ],
          },
        ];
        return new SyncContainer({
          documentStatusStore: options.documentStatusStore,
          connectorRegistry: new Map([[OTHER_SOURCE, connector]]),
          syncStateStore: options.syncStateStore,
          documentIngest: fakeDocumentIngest({
            indexDocumentImpl: async (input) => {
              if (options.failIds.has(input.sourceID)) throw new Error("Entity failed to be updated: 3");
              return { documentId: "d", chunkCount: 1 } as never;
            },
          }),
          tenantResolver: fakeTenantResolver(),
          instanceSource: new StaticConnectorInstanceSource(instances),
          clock: fixedClock("2026-07-24T00:00:00.000Z"),
          randomSource: fixedRandomSource(),
        }).execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");
      }

      it("records only the failing document, prefixes the stored error with its qualified sourceId, and persists last-run counts", async () => {
        const { store: documentStatusStore, rows } = fakeDocumentStatusStore();
        const { store: syncStateStore, upsertCalls } = fakeSyncStateStore();

        const outcome = await githubRun({
          failIds: new Set([`${CONNECTOR_INSTANCE}:bad`]),
          events: ["ok-1", "bad", "ok-2"],
          documentStatusStore,
          syncStateStore,
        });

        expect(outcome).toMatchObject({ status: "ok", lastDocumentError: `${CONNECTOR_INSTANCE}:bad: Entity failed to be updated: 3` });
        expect([...rows.values()].map((r) => ({ id: r.sourceId, err: r.lastError }))).toEqual([
          { id: `${CONNECTOR_INSTANCE}:bad`, err: "Entity failed to be updated: 3" },
        ]);
        expect(upsertCalls.at(-1)).toMatchObject({
          lastRunDocumentsDelivered: 2,
          lastRunDocumentsFailed: 1,
          lastErrorOrigin: "documents",
        });
      });

      it("clears a prior failure when the document later succeeds, without inserting a row for other successes", async () => {
        const { store: documentStatusStore, rows } = fakeDocumentStatusStore();
        const { store: syncStateStore } = fakeSyncStateStore();
        await githubRun({ failIds: new Set([`${CONNECTOR_INSTANCE}:bad`]), events: ["bad"], documentStatusStore, syncStateStore });

        const second = fakeSyncStateStore();
        await githubRun({ failIds: new Set(), events: ["bad", "fine"], documentStatusStore, syncStateStore: second.store });

        expect([...rows.values()]).toEqual([expect.objectContaining({ sourceId: `${CONNECTOR_INSTANCE}:bad`, lastError: null, lastSuccessAt: "2026-07-24T00:00:00.000Z" })]);
        expect(second.upsertCalls.at(-1)).toMatchObject({ lastRunDocumentsDelivered: 2, lastRunDocumentsFailed: 0, lastError: null, lastErrorOrigin: null });
      });
    });

    it("a successful delete clears an earlier failure row for that document", async () => {
      const { store: documentStatusStore, rows } = fakeDocumentStatusStore();
      const failing = `${CONNECTOR_INSTANCE}:page-2`;
      await documentStatusStore.recordAttempt({
        tenantId: TENANT_ID, source: SOURCE, sourceId: failing, containerKey: CONTAINER_KEY,
        spaceKey: null, title: null, attemptedAt: "2026-07-23T00:00:00.000Z", success: false, error: "boom",
      });
      const connector = new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [{ events: [{ type: "delete" as const, sourceId: "page-2" }], cursor: "c1", hasMore: false }],
      });

      await new SyncContainer({
        documentStatusStore,
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore: fakeSyncStateStore().store,
        documentIngest: fakeDocumentIngest(),
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(makeInstances()),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
      }).execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

      expect([...rows.values()]).toEqual([expect.objectContaining({ sourceId: failing, lastError: null })]);
    });

    it("writes NO connector_document_status row for a delete event, and a deleteDocument failure still sets lastDocumentError exactly as before this WP", async () => {
      const connector = new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [{ events: [{ type: "delete" as const, sourceId: "page-2" }], cursor: "c1", hasMore: false }],
      });
      // fakeDocumentIngest has no deleteDocumentImpl hook (only
      // indexDocumentImpl) — script the delete failure directly on the
      // returned fake's mock instead.
      const documentIngest = fakeDocumentIngest();
      documentIngest.deleteDocument = vi.fn(async () => {
        throw new Error("delete exploded");
      });
      const { store: documentStatusStore, rows } = fakeDocumentStatusStore();
      const { store: syncStateStore, upsertCalls } = fakeSyncStateStore();

      const useCase = new SyncContainer({
        documentStatusStore,
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore,
        documentIngest,
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(makeInstances()),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
      });

      const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

      expect(outcome.status).toBe("ok");
      expect(rows.size).toBe(0);
      expect(documentStatusStore.recordAttempt).not.toHaveBeenCalled();
      // The delete branch's original error handling survived this WP's
      // restructuring — lastError still lands in the persisted sync state.
      expect(upsertCalls.at(-1)?.lastError).toBe("acme-confluence:page-2: delete exploded");
    });

    it("a recordAttempt that throws on the SUCCESS path never affects the indexing outcome — the document still counts as upserted", async () => {
      const connector = new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [{ events: [upsertEventWithSpace("page-1", "ARCH")], cursor: "c1", hasMore: false }],
      });
      const { store: documentStatusStore } = fakeDocumentStatusStore({ throwOnRecordAttemptCall: 1 });
      const { store: syncStateStore, upsertCalls } = fakeSyncStateStore();

      const useCase = new SyncContainer({
        documentStatusStore,
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore,
        documentIngest: fakeDocumentIngest(),
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(makeInstances()),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
      });

      const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

      expect(outcome.status).toBe("ok");
      if (outcome.status === "ok") {
        expect(outcome.qualifiedSourceIdsUpserted).toEqual([`${CONNECTOR_INSTANCE}:page-1`]);
      }
      // The indexing outcome is unaffected: no document error was recorded.
      expect(upsertCalls.at(-1)?.lastError).toBeNull();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "connectors: document status write failed",
        expect.objectContaining({ tenantId: TENANT_ID, source: SOURCE }),
      );
    });

    it("a recordAttempt that throws on the FAILURE path does not abort the loop — the rest of that page's deliveries still process", async () => {
      let indexCallCount = 0;
      const connector = new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [
          {
            events: [upsertEventWithSpace("page-1", "ARCH"), upsertEventWithSpace("page-2", "ARCH")],
            cursor: "c1",
            hasMore: false,
          },
        ],
      });
      const documentIngest = fakeDocumentIngest({
        indexDocumentImpl: async (input) => {
          indexCallCount += 1;
          if (indexCallCount === 1) {
            throw new Error("indexing failed for page-1");
          }
          return { documentId: input.sourceID, chunksIndexed: 1 };
        },
      });
      // The FIRST recordAttempt call overall is page-1's failure-path call
      // (indexDocument throws before any success-path call happens) —
      // script THAT one to throw.
      const { store: documentStatusStore } = fakeDocumentStatusStore({ throwOnRecordAttemptCall: 1 });
      const { store: syncStateStore, upsertCalls } = fakeSyncStateStore();

      const useCase = new SyncContainer({
        documentStatusStore,
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore,
        documentIngest,
        tenantResolver: fakeTenantResolver(),
        instanceSource: new StaticConnectorInstanceSource(makeInstances()),
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
      });

      const outcome = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental");

      expect(outcome.status).toBe("ok");
      // Both documents were attempted — the scripted status-write failure
      // for page-1 never aborted processing of page-2.
      expect(documentIngest.indexDocumentCalls.map((c) => c.sourceID)).toEqual([
        `${CONNECTOR_INSTANCE}:page-1`,
        `${CONNECTOR_INSTANCE}:page-2`,
      ]);
      if (outcome.status === "ok") {
        expect(outcome.qualifiedSourceIdsUpserted).toEqual([`${CONNECTOR_INSTANCE}:page-2`]);
      }
      // page-1's real indexing failure is still recorded, unmasked by the
      // status-write failure.
      expect(upsertCalls.at(-1)?.lastError).toBe("acme-confluence:page-1: indexing failed for page-1");
    });
  });

  describe("write-time fence (spec-projects D11)", () => {
    const upsert = (id: string) => ({
      type: "upsert" as const,
      document: {
        sourceId: id,
        sourceUrl: null,
        title: null,
        content: "x",
        format: "html" as const,
        assertedAt: "2026-07-01T00:00:00.000Z",
        metadata: {},
      },
    });

    /** Source whose list() yields the scripted steps in order, repeating the last. */
    function scriptedSource(...steps: Array<ConnectorInstanceConfig[] | Error>) {
      let i = 0;
      return {
        list: async () => {
          const step = steps[Math.min(i++, steps.length - 1)]!;
          if (step instanceof Error) throw step;
          return step;
        },
      };
    }

    function run(events: ReturnType<typeof upsert>[] | Array<{ type: "delete"; sourceId: string }>, source: ReturnType<typeof scriptedSource>) {
      const connector = new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [{ events: events as never, cursor: "c1", hasMore: false }],
      });
      const { store, upsertCalls } = fakeSyncStateStore();
      const documentIngest = fakeDocumentIngest();
      const useCase = new SyncContainer({
        documentStatusStore: fakeDocumentStatusStore().store,
        connectorRegistry: new Map([[SOURCE, connector]]),
        syncStateStore: store,
        documentIngest,
        tenantResolver: fakeTenantResolver(),
        instanceSource: source,
        clock: fixedClock("2026-07-24T00:00:00.000Z"),
        randomSource: fixedRandomSource(),
      });
      return { documentIngest, upsertCalls, execute: () => useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY, "incremental") };
    }

    it("aborts without writing or persisting state when the container is removed after the run started", async () => {
      const t = run([upsert("a"), upsert("b")], scriptedSource(makeInstances(), []));
      await expect(t.execute()).rejects.toThrow("was removed mid-run; sync aborted");
      expect(t.documentIngest.indexDocumentCalls).toEqual([]);
      expect(t.upsertCalls).toEqual([]);
    });

    it("re-checks the fence every 50 events, not per document, and stops at the first check that finds the container gone", async () => {
      // reads: execute head, event 0, then gone at event 50.
      const events = Array.from({ length: 60 }, (_, n) => upsert(`d${n}`));
      const t = run(events, scriptedSource(makeInstances(), makeInstances(), []));
      await expect(t.execute()).rejects.toBeInstanceOf(ContainerRemovedMidRunError);
      expect(t.documentIngest.indexDocumentCalls).toHaveLength(50);
      expect(t.upsertCalls).toEqual([]);
    });

    it("fences deletes too", async () => {
      const t = run([{ type: "delete", sourceId: "a" }], scriptedSource(makeInstances(), []));
      await expect(t.execute()).rejects.toThrow("was removed mid-run");
      expect(t.documentIngest.deleteDocument).not.toHaveBeenCalled();
    });

    it("aborts when the container is re-keyed to another tenant (tenant isolation)", async () => {
      const other = makeInstances().map((i) => ({ ...i, tenantId: "22222222-2222-2222-2222-222222222222" }));
      const t = run([upsert("a")], scriptedSource(makeInstances(), other));
      await expect(t.execute()).rejects.toThrow("was removed mid-run");
      expect(t.documentIngest.indexDocumentCalls).toEqual([]);
    });

    it("keeps syncing on a source outage once a last-good list exists (architecture rule 12)", async () => {
      const t = run([upsert("a")], scriptedSource(makeInstances(), new Error("db down")));
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await t.execute();
      expect(t.documentIngest.indexDocumentCalls).toHaveLength(1);
    });
  });
});
