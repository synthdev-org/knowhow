import { describe, expect, it, vi } from "vitest";

import type { StructureDiff } from "../domain/dtos.js";
import { ApproveStructureChange } from "./approve-structure-change.js";
import { createFakeStructureStore } from "./fakes.js";
import { ProposeStructureChange } from "./propose-structure-change.js";

const TENANT = "tenant-a";

function splitDiff(): StructureDiff {
  return {
    entries: [
      {
        page: { slug: "child-1", title: "Child 1", kind: "cluster", memberEntityIds: ["e1"], sidebarPath: "topic-hub", status: "published", origin: "reconciled" },
        reason: "split",
        previousPageIds: ["old-page-id"],
        signals: {},
      },
      {
        page: { slug: "child-2", title: "Child 2", kind: "cluster", memberEntityIds: ["e2"], sidebarPath: "topic-hub", status: "published", origin: "reconciled" },
        reason: "split",
        signals: {},
      },
      {
        page: { slug: "topic-hub", title: "Topic", kind: "hub", memberEntityIds: [], sidebarPath: "", status: "published", origin: "reconciled" },
        reason: "split",
        retiredSlugs: ["old-topic"],
        signals: {},
      },
    ],
  };
}

describe("ApproveStructureChange", () => {
  it("applies every page write AND writes the retired-slug redirect in the SAME call (FR6)", async () => {
    const store = createFakeStructureStore();
    const propose = new ProposeStructureChange({ structureStore: store });
    const proposal = await propose.execute(TENANT, splitDiff());
    const approve = new ApproveStructureChange({ structureStore: store });

    await approve.execute(TENANT, proposal.id, "maintainer@example.com");

    // ONE call carries BOTH the page writes and the redirect write — proof
    // they can't partially fail as separate operations (FR6).
    expect(store.approveStructureChange).toHaveBeenCalledTimes(1);
    const [, input] = vi.mocked(store.approveStructureChange).mock.calls[0]!;
    expect(input.pages).toHaveLength(3);
    expect(input.redirects).toEqual([{ oldSlug: "old-topic", newSlug: "topic-hub" }]);
  });

  it("creates the split's hub page in the same transaction as its children (FR13) — never separately", async () => {
    const store = createFakeStructureStore();
    const propose = new ProposeStructureChange({ structureStore: store });
    const proposal = await propose.execute(TENANT, splitDiff());
    const approve = new ApproveStructureChange({ structureStore: store });

    await approve.execute(TENANT, proposal.id, "maintainer@example.com");

    const pages = store.state.pages;
    const hub = pages.find((p) => p.kind === "hub");
    const children = pages.filter((p) => p.kind === "cluster");
    expect(hub).toBeDefined();
    expect(children).toHaveLength(2);
    expect(children.every((c) => c.sidebarPath === hub!.slug)).toBe(true);
  });

  it("marks the proposal approved with the reviewer", async () => {
    const store = createFakeStructureStore();
    const propose = new ProposeStructureChange({ structureStore: store });
    const proposal = await propose.execute(TENANT, splitDiff());
    const approve = new ApproveStructureChange({ structureStore: store });

    const result = await approve.execute(TENANT, proposal.id, "maintainer@example.com");

    expect(result.status).toBe("approved");
    expect(result.reviewedBy).toBe("maintainer@example.com");
  });

  it("throws when the proposal doesn't exist", async () => {
    const store = createFakeStructureStore();
    const approve = new ApproveStructureChange({ structureStore: store });

    await expect(approve.execute(TENANT, "does-not-exist", "reviewer")).rejects.toThrow(/no structure_change_proposal/);
  });

  it("throws when the proposal isn't pending (already approved)", async () => {
    const store = createFakeStructureStore();
    const propose = new ProposeStructureChange({ structureStore: store });
    const proposal = await propose.execute(TENANT, splitDiff());
    const approve = new ApproveStructureChange({ structureStore: store });
    await approve.execute(TENANT, proposal.id, "first-reviewer");

    await expect(approve.execute(TENANT, proposal.id, "second-reviewer")).rejects.toThrow(/not "pending"/);
  });
});
