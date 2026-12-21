import { describe, expect, it, vi } from "vitest";

import type { StructureDiff } from "../domain/dtos.js";
import { ApproveStructureChange } from "./approve-structure-change.js";
import { createFakeStructureStore, seedPage } from "./fakes.js";
import { ProposeStructureChange } from "./propose-structure-change.js";

const TENANT = "tenant-a";

function splitDiff(previousPageId: string): StructureDiff {
  return {
    entries: [
      {
        page: { slug: "child-1", title: "Child 1", kind: "cluster", memberEntityIds: ["e1"], sidebarPath: "topic-hub", status: "published", origin: "reconciled" },
        reason: "split",
        previousPageIds: [previousPageId],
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
  it("writes no redirect from a slug another entry in the same diff creates as a live page", async () => {
    const store = createFakeStructureStore();
    const proposal = await new ProposeStructureChange({ structureStore: store }).execute(TENANT, {
      entries: [
        { page: { slug: "a", title: "A", kind: "cluster", memberEntityIds: [], sidebarPath: "", status: "published", origin: "reconciled" }, reason: "merged", retiredSlugs: ["b"], signals: {} },
        { page: { slug: "b", title: "B", kind: "cluster", memberEntityIds: [], sidebarPath: "", status: "published", origin: "reconciled" }, reason: "merged", signals: {} },
      ],
    });

    await new ApproveStructureChange({ structureStore: store }).execute(TENANT, proposal.id, "m@example.com");

    expect(vi.mocked(store.approveStructureChange).mock.calls[0]![1].redirects).toEqual([]);
  });

  it("applies every page write AND writes the retired-slug redirect in the SAME call (FR6)", async () => {
    const store = createFakeStructureStore();
    const propose = new ProposeStructureChange({ structureStore: store });
    const proposal = await propose.execute(TENANT, splitDiff("old-page-id"));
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
    const proposal = await propose.execute(TENANT, splitDiff("old-page-id"));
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
    const proposal = await propose.execute(TENANT, splitDiff("old-page-id"));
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
    const proposal = await propose.execute(TENANT, splitDiff("old-page-id"));
    const approve = new ApproveStructureChange({ structureStore: store });
    await approve.execute(TENANT, proposal.id, "first-reviewer");

    await expect(approve.execute(TENANT, proposal.id, "second-reviewer")).rejects.toThrow(/not "pending"/);
  });

  it("retires every entry's previousPageIds (FR6) so the old page stops resolving under its own slug", async () => {
    const store = createFakeStructureStore();
    const oldPage = seedPage(store.state, TENANT, { kind: "cluster", slug: "old-topic", title: "Old Topic" });
    const propose = new ProposeStructureChange({ structureStore: store });
    const proposal = await propose.execute(TENANT, splitDiff(oldPage.id));
    const approve = new ApproveStructureChange({ structureStore: store });

    await approve.execute(TENANT, proposal.id, "maintainer@example.com");

    const [, input] = vi.mocked(store.approveStructureChange).mock.calls[0]!;
    expect(input.retiredPageIds).toEqual([oldPage.id]);
    // The absorbed source page must actually be gone — otherwise it keeps
    // answering its own ("retired") slug directly and the wiki.redirect row
    // written above (old-topic -> topic-hub) is never reached, since
    // GetPage only consults wiki.redirect after a PageNotFoundError.
    expect(store.state.pages.some((p) => p.id === oldPage.id)).toBe(false);
  });

  it("retires every merged page (multiple previousPageIds on one entry), not just the first", async () => {
    const store = createFakeStructureStore();
    const pageA = seedPage(store.state, TENANT, { kind: "cluster", slug: "topic-a", title: "Topic A" });
    const pageB = seedPage(store.state, TENANT, { kind: "cluster", slug: "topic-b", title: "Topic B" });
    const mergeDiff: StructureDiff = {
      entries: [
        {
          page: { slug: "topic-merged", title: "Merged Topic", kind: "cluster", memberEntityIds: ["e1", "e2"], sidebarPath: "", status: "published", origin: "reconciled" },
          reason: "merged",
          previousPageIds: [pageA.id, pageB.id],
          retiredSlugs: [pageA.slug, pageB.slug],
          signals: {},
        },
      ],
    };
    const propose = new ProposeStructureChange({ structureStore: store });
    const proposal = await propose.execute(TENANT, mergeDiff);
    const approve = new ApproveStructureChange({ structureStore: store });

    await approve.execute(TENANT, proposal.id, "maintainer@example.com");

    expect(store.state.pages.some((p) => p.id === pageA.id || p.id === pageB.id)).toBe(false);
    expect(store.state.redirects).toEqual(
      expect.arrayContaining([
        { id: expect.any(String), tenantId: TENANT, oldSlug: pageA.slug, newSlug: "topic-merged", retiredAt: expect.any(String) },
        { id: expect.any(String), tenantId: TENANT, oldSlug: pageB.slug, newSlug: "topic-merged", retiredAt: expect.any(String) },
      ]),
    );
  });
});
