import { describe, expect, it, vi } from "vitest";

import { NotifyingProjectStore } from "./notifying-project-store.js";
import { InMemoryProjectStore } from "./test-support.js";

const src = { source: "code", containerKey: "k", config: {}, scopes: ["global"], trustTier: 2 as const, sensitivity: "internal" as const };

describe("NotifyingProjectStore", () => {
  it("notifies after every mutation, including a rejected one, and never on reads", async () => {
    const onWrite = vi.fn();
    const store = new NotifyingProjectStore(new InMemoryProjectStore(), onWrite);
    const created = await store.createProject({ tenantId: "t", name: "P", policy: { llmEnrichment: false }, sources: [src] });
    const sourceId = created.sources[0]!.id;
    await store.updateProject("t", created.project.id, { name: "Q" });
    await store.updateSource("t", created.project.id, sourceId, { status: "disabled" });
    await store.addSource("t", created.project.id, { ...src, containerKey: "k2" });
    await store.removeSource("t", created.project.id, sourceId);
    expect(onWrite).toHaveBeenCalledTimes(5);

    await expect(store.removeSource("t", created.project.id, "missing")).rejects.toThrow();
    expect(onWrite).toHaveBeenCalledTimes(6);

    await store.getProject("t", created.project.id);
    await store.listProjects("t");
    await store.listContainerKeys("t", "code");
    await store.counts("t");
    expect(onWrite).toHaveBeenCalledTimes(6);
  });
});
