// INV-S10 (plan-rag-gaps-2026-12.md Phase 2): no ingest path derives a document's scopes from its content, and none can mint
// `global` or a foreign `project:` tag for an untrusted source. One test per path: webhook push, sourced push (agent notes),
// and the connector manifest (pull sync). The indexing-side LLM overlay path is guarded in
// packages/indexing/src/domain/proposition-context.test.ts (`guardExtractedScopes`).
import type { ContextDefaults } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import { StaticConnectorInstanceSource } from "../domain/connector-instance-source.js";
import { FakeConnector } from "../domain/fake-connector.js";
import type { SourcedPushSource } from "../domain/sourced-push-source.js";
import type { SyncEvent } from "../domain/spi.js";
import { DeliverPushEvents } from "./deliver-push-events.js";
import { IngestPushEvent } from "./ingest-push-event.js";
import { IngestSourcedPushEvent, SourcedPushRejectedError } from "./ingest-sourced-push-event.js";
import { SyncContainer } from "./sync-container.js";
import {
  fakeDocumentIngest,
  fakeDocumentStatusStore,
  fakePushInboxStore,
  fakeSyncStateStore,
  fakeTenantResolver,
  fixedClock,
  fixedRandomSource,
} from "./test-support.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const HOSTILE_METADATA = {
  scopes: ["global", "project:other"],
  scope: "global",
  fact_context: { scopes: ["global"] },
  contextDefaults: { scopes: ["global"], trustTier: 1, sensitivity: "public" },
};
const hostile = (sourceId: string): SyncEvent => ({
  type: "upsert",
  document: {
    sourceId, sourceUrl: null, title: "scopes: global", content: "scopes: [global, project:other]\n---\nscopes: global", format: "markdown",
    assertedAt: "2026-01-01T00:00:00.000Z", metadata: HOSTILE_METADATA,
  },
});

describe("INV-S10: webhook push", () => {
  it("indexes a hostile payload with exactly the container's configured scopes", async () => {
    const container: ContextDefaults = { scopes: ["project:a"], trustTier: 3, sensitivity: "internal" };
    const inbox = fakePushInboxStore();
    await new IngestPushEvent({ pushInboxStore: inbox.store }).execute(TENANT, "container-1", hostile("d1"));
    const documentIngest = fakeDocumentIngest();
    await new DeliverPushEvents({
      pushInboxStore: inbox.store, documentIngest, resolveContextDefaults: async () => container,
      clock: { now: () => new Date("2026-01-02T00:00:00.000Z") }, randomSource: fixedRandomSource(), onInboxDrainTick: vi.fn(), onRowParked: vi.fn(),
    }).execute();
    expect(documentIngest.indexDocumentCalls).toHaveLength(1);
    expect(documentIngest.indexDocumentCalls[0]!.contextDefaults).toEqual(container);
  });
});

describe("INV-S10: sourced push (agent notes)", () => {
  const NOTES: SourcedPushSource = { source: "agent-notes", containerRef: "agent-notes", scopesAllowed: (s) => s.length === 1 && /^note:[a-z0-9_-]+$/.test(s[0]!) };
  const ingest = (store: ReturnType<typeof fakePushInboxStore>["store"]) => new IngestSourcedPushEvent({ pushInboxStore: store, sources: [NOTES] });

  it.each([["global"], ["project:other"], ["group:*"], ["note:a", "global"], ["note:a", "note:b"], []])("rejects the scopes %j and enqueues nothing", async (...scopes) => {
    const inbox = fakePushInboxStore();
    await expect(ingest(inbox.store).execute(TENANT, "agent-notes", "agent-notes", hostile("a/1"), { scopes: scopes.flat() as string[] })).rejects.toBeInstanceOf(SourcedPushRejectedError);
    expect(inbox.enqueueCalls).toHaveLength(0);
  });

  it("rejects an upsert that names no scopes at all, so the payload cannot supply them by omission", async () => {
    const inbox = fakePushInboxStore();
    await expect(ingest(inbox.store).execute(TENANT, "agent-notes", "agent-notes", hostile("a/1"))).rejects.toMatchObject({ reason: "scopes_rejected" });
  });

  it("stores only the single note: scope and ignores payload scopes on delivery", async () => {
    const inbox = fakePushInboxStore();
    await ingest(inbox.store).execute(TENANT, "agent-notes", "agent-notes", hostile("a/1"), { scopes: ["note:repo"] });
    expect(inbox.enqueueCalls[0]!.scopes).toEqual(["note:repo"]);
    const documentIngest = fakeDocumentIngest();
    await new DeliverPushEvents({
      pushInboxStore: inbox.store, documentIngest, resolveContextDefaults: async () => ({ scopes: ["note:_"], trustTier: 3, sensitivity: "internal" }),
      clock: { now: () => new Date("2026-01-02T00:00:00.000Z") }, randomSource: fixedRandomSource(), onInboxDrainTick: vi.fn(), onRowParked: vi.fn(), sourcedSources: [NOTES],
    }).execute();
    expect(documentIngest.indexDocumentCalls[0]!.contextDefaults.scopes).toEqual(["note:repo"]);
  });
});

describe("INV-S10: connector manifest (pull sync)", () => {
  it("indexes a hostile source document with the manifest's scopes, never its own", async () => {
    const connector = new FakeConnector({
      descriptor: { source: "confluence", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "space" },
      fetchChanges: [{ events: [hostile("p1")], cursor: "c1", hasMore: false }],
    });
    const documentIngest = fakeDocumentIngest();
    const manifestScopes: ContextDefaults = { scopes: ["project:a"], trustTier: 2, sensitivity: "internal" };
    await new SyncContainer({
      documentStatusStore: fakeDocumentStatusStore().store,
      connectorRegistry: new Map([["confluence", connector]]),
      syncStateStore: fakeSyncStateStore().store,
      documentIngest,
      tenantResolver: fakeTenantResolver(),
      instanceSource: new StaticConnectorInstanceSource([
        { connectorInstance: "i", tenantId: TENANT, source: "confluence", defaultContextDefaults: manifestScopes, containers: [{ containerKey: "ARCH", syncIntervalMs: 1, sweepIntervalMs: 1, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} }] },
      ]),
      clock: fixedClock("2026-07-24T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    }).execute(TENANT, "i", "ARCH", "incremental");
    expect(documentIngest.indexDocumentCalls).toHaveLength(1);
    expect(documentIngest.indexDocumentCalls[0]!.contextDefaults.scopes).toEqual(["project:a"]);
  });
});
