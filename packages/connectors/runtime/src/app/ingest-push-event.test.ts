// Unit tests for IngestPushEvent (spec-webhook-connector.md "Durable inbox —
// what `202` means"). Faked PushInboxStore only — per rule-testing rule 4,
// fakes only at ports; this use case has no other dependency to fake.

import { describe, expect, it } from "vitest";

import type { SyncEvent } from "../domain/spi.js";
import { IngestPushEvent } from "./ingest-push-event.js";
import { fakePushInboxStore } from "./test-support.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const CONTAINER_REF = "22222222-2222-2222-2222-222222222222";

const UPSERT_EVENT: SyncEvent = {
  type: "upsert",
  document: {
    sourceId: "42",
    sourceUrl: "https://example.com/42",
    title: "A title",
    content: "hello world",
    format: "plaintext",
    assertedAt: "2026-08-01T00:00:00.000Z",
    metadata: {},
  },
};

describe("IngestPushEvent", () => {
  it("enqueues the exact event under the given tenant/containerRef before resolving", async () => {
    const { store, enqueueCalls } = fakePushInboxStore();
    const useCase = new IngestPushEvent({ pushInboxStore: store });

    await useCase.execute(TENANT_ID, CONTAINER_REF, UPSERT_EVENT);

    expect(enqueueCalls).toHaveLength(1);
    expect(enqueueCalls[0]).toEqual({
      tenantId: TENANT_ID,
      source: "webhook",
      containerRef: CONTAINER_REF,
      event: UPSERT_EVENT,
    });
  });

  it("enqueues a delete event exactly as given, without any indexing/document-ingest work", async () => {
    const { store, enqueueCalls } = fakePushInboxStore();
    const useCase = new IngestPushEvent({ pushInboxStore: store });
    const deleteEvent: SyncEvent = { type: "delete", sourceId: "gone" };

    await useCase.execute(TENANT_ID, CONTAINER_REF, deleteEvent);

    expect(enqueueCalls[0]?.event).toEqual(deleteEvent);
  });

  it("resolves only after the store's enqueue call resolves — awaits the durable write, never fires-and-forgets", async () => {
    let enqueueResolved = false;
    const store = fakePushInboxStore().store;
    const originalEnqueue = store.enqueue;
    store.enqueue = async (input) => {
      await originalEnqueue(input);
      enqueueResolved = true;
    };
    const useCase = new IngestPushEvent({ pushInboxStore: store });

    await useCase.execute(TENANT_ID, CONTAINER_REF, UPSERT_EVENT);

    expect(enqueueResolved).toBe(true);
  });

  it("propagates an enqueue failure rather than swallowing it — a failed durable write must never look like an accepted 202", async () => {
    const store = fakePushInboxStore().store;
    store.enqueue = async () => {
      throw new Error("db unavailable");
    };
    const useCase = new IngestPushEvent({ pushInboxStore: store });

    await expect(useCase.execute(TENANT_ID, CONTAINER_REF, UPSERT_EVENT)).rejects.toThrow("db unavailable");
  });
});
