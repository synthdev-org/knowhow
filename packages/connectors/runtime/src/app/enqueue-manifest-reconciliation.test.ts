// Unit tests for EnqueueManifestReconciliation (docs/plans/plan-webhook-
// completion.md Phase 3). Faked ManifestReconciliationStore only — per
// rule-testing rule 4, fakes only at ports; this use case has no other
// dependency to fake. Mirrors ingest-push-event.test.ts's exact style.

import { describe, expect, it } from "vitest";

import { EnqueueManifestReconciliation } from "./enqueue-manifest-reconciliation.js";
import { fakeManifestReconciliationStore } from "./test-support.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const CONTAINER_REF = "22222222-2222-2222-2222-222222222222";

describe("EnqueueManifestReconciliation", () => {
  it("enqueues the exact liveSourceIds under the given tenant/containerRef, stamped with the webhook source, before resolving", async () => {
    const { store, enqueueCalls } = fakeManifestReconciliationStore();
    const useCase = new EnqueueManifestReconciliation({ manifestReconciliationStore: store });

    await useCase.execute(TENANT_ID, CONTAINER_REF, ["keep-1", "keep-2"]);

    expect(enqueueCalls).toHaveLength(1);
    expect(enqueueCalls[0]).toEqual({
      tenantId: TENANT_ID,
      source: "webhook",
      containerRef: CONTAINER_REF,
      liveSourceIds: ["keep-1", "keep-2"],
    });
  });

  it("renames the tenantID constructor argument to tenantId on the enqueued input — the store's own field naming, not the use case's", async () => {
    const { store, enqueueCalls } = fakeManifestReconciliationStore();
    const useCase = new EnqueueManifestReconciliation({ manifestReconciliationStore: store });

    await useCase.execute(TENANT_ID, CONTAINER_REF, []);

    expect(enqueueCalls[0]).toHaveProperty("tenantId", TENANT_ID);
    expect(enqueueCalls[0]).not.toHaveProperty("tenantID");
  });

  it("enqueues an empty liveSourceIds exactly as given — a manifest declaring nothing live is valid input, not an error", async () => {
    const { store, enqueueCalls } = fakeManifestReconciliationStore();
    const useCase = new EnqueueManifestReconciliation({ manifestReconciliationStore: store });

    await useCase.execute(TENANT_ID, CONTAINER_REF, []);

    expect(enqueueCalls[0]?.liveSourceIds).toEqual([]);
  });

  it("resolves only after the store's enqueue call resolves — awaits the durable write, never fires-and-forgets", async () => {
    let enqueueResolved = false;
    const store = fakeManifestReconciliationStore().store;
    const originalEnqueue = store.enqueue;
    store.enqueue = async (input) => {
      await originalEnqueue(input);
      enqueueResolved = true;
    };
    const useCase = new EnqueueManifestReconciliation({ manifestReconciliationStore: store });

    await useCase.execute(TENANT_ID, CONTAINER_REF, ["keep-1"]);

    expect(enqueueResolved).toBe(true);
  });

  it("propagates an enqueue failure rather than swallowing it — a failed durable write must never look like an accepted 202", async () => {
    const store = fakeManifestReconciliationStore().store;
    store.enqueue = async () => {
      throw new Error("db unavailable");
    };
    const useCase = new EnqueueManifestReconciliation({ manifestReconciliationStore: store });

    await expect(useCase.execute(TENANT_ID, CONTAINER_REF, ["keep-1"])).rejects.toThrow("db unavailable");
  });
});
