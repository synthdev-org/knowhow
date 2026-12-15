import { describe, expect, it } from "vitest";

import { createFakeStructureStore, seedObservation, seedPage } from "./fakes.js";
import { DEFAULT_RECONCILE_WINDOW, ReconcileStructure } from "./reconcile-structure.js";

const TENANT = "tenant-a";

describe("ReconcileStructure — persistence bar over accumulated observations", () => {
  it("proposes nothing when there is no observation history at all", async () => {
    const store = createFakeStructureStore();
    const useCase = new ReconcileStructure({ structureStore: store });

    const result = await useCase.execute(TENANT);

    expect(result).toBeNull();
    expect(store.state.proposals).toHaveLength(0);
  });

  it("proposes only groupings that persisted across the supermajority of the trailing window, never a below-bar one", async () => {
    const store = createFakeStructureStore();
    // Latest rerun carries BOTH candidates; earlier reruns only re-affirm
    // "stable" (by Jaccard overlap, under a DIFFERENT candidateId each time
    // — proving the match is entity-overlap-based, never by raw id, FR3).
    seedObservation(store.state, TENANT, {
      rerunRef: "r4",
      observedAt: "2026-07-04T00:00:00Z",
      groupings: [
        { candidateId: "community:stable-latest", memberEntityIds: ["e1", "e2", "e3"] },
        { candidateId: "community:transient", memberEntityIds: ["x1", "x2"] },
      ],
      signature: { nodes: [] },
    });
    seedObservation(store.state, TENANT, {
      rerunRef: "r3",
      observedAt: "2026-07-03T00:00:00Z",
      groupings: [{ candidateId: "community:c3", memberEntityIds: ["e1", "e2", "e3"] }],
      signature: { nodes: [] },
    });
    seedObservation(store.state, TENANT, {
      rerunRef: "r2",
      observedAt: "2026-07-02T00:00:00Z",
      groupings: [{ candidateId: "community:c2", memberEntityIds: ["e1", "e2", "e3"] }],
      signature: { nodes: [] },
    });
    seedObservation(store.state, TENANT, {
      rerunRef: "r1",
      observedAt: "2026-07-01T00:00:00Z",
      groupings: [{ candidateId: "other", memberEntityIds: ["z1", "z2"] }], // no overlap with either candidate
      signature: { nodes: [] },
    });

    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 4, minPersistence: 0.75, jaccardMin: 0.6 } });
    const proposal = await useCase.execute(TENANT);

    expect(proposal).not.toBeNull();
    expect(proposal!.diff.entries).toHaveLength(1);
    expect(proposal!.diff.entries[0]!.page.memberEntityIds).toEqual(["e1", "e2", "e3"]);
    expect(proposal!.diff.entries[0]!.reason).toBe("added");
    // "community:transient" (1/4 = 25% persistence) never appears.
    expect(proposal!.diff.entries.some((e) => e.page.memberEntityIds.includes("x1"))).toBe(false);
  });

  it("never fetches existing pages when every candidate in the window falls below the persistence bar", async () => {
    const store = createFakeStructureStore();
    // Candidate appears in only 1 of 2 runs -> 50% persistence, below the 75% bar.
    seedObservation(store.state, TENANT, {
      rerunRef: "r2",
      observedAt: "2026-07-02T00:00:00Z",
      groupings: [{ candidateId: "community:c1", memberEntityIds: ["e1", "e2", "e3"] }],
      signature: { nodes: [] },
    });
    seedObservation(store.state, TENANT, {
      rerunRef: "r1",
      observedAt: "2026-07-01T00:00:00Z",
      groupings: [{ candidateId: "other", memberEntityIds: ["z1", "z2"] }],
      signature: { nodes: [] },
    });
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 2, minPersistence: 0.75, jaccardMin: 0.6 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal).toBeNull();
    // No eligible candidate at all -> the use case shouldn't even bother
    // reading the current page set to diff against.
    expect(store.listPages).not.toHaveBeenCalled();
  });

  it("applies the shipped defaults (90-run window, 0.75 persistence bar, 0.5 Jaccard bar) when no config is given at all", async () => {
    const store = createFakeStructureStore();
    seedObservation(store.state, TENANT, {
      rerunRef: "r1",
      groupings: [{ candidateId: "community:only", memberEntityIds: ["e1", "e2", "e3"] }],
      signature: { nodes: [] },
    });
    const useCase = new ReconcileStructure({ structureStore: store }); // no `config` at all

    const proposal = await useCase.execute(TENANT);

    expect(store.listObservations).toHaveBeenCalledWith(TENANT, { limit: DEFAULT_RECONCILE_WINDOW });
    // A single run trivially clears the persistence bar (1/1 = 100%) and the
    // default Jaccard bar for self-matching a run against itself — this
    // only comes out non-null if ALL THREE shipped defaults actually apply.
    expect(proposal).not.toBeNull();
    expect(proposal!.diff.entries).toHaveLength(1);
    expect(proposal!.diff.entries[0]!.reason).toBe("added");
  });
});

describe("ReconcileStructure — Jaccard-based diff classification", () => {
  function seedLatestOnly(store: ReturnType<typeof createFakeStructureStore>, memberEntityIds: string[], candidateId = "community:c1") {
    seedObservation(store.state, TENANT, { rerunRef: "r1", groupings: [{ candidateId, memberEntityIds }], signature: { nodes: [] } });
  }

  it("proposes 'added' for an eligible candidate matching no existing page", async () => {
    const store = createFakeStructureStore();
    seedLatestOnly(store, ["e1", "e2", "e3"]);
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal!.diff.entries).toHaveLength(1);
    expect(proposal!.diff.entries[0]).toMatchObject({ reason: "added" });
    // 3 members: neither below the shallow floor (default 2) nor above the
    // overload ceiling (default 40) — both reviewer-rubric signals false.
    expect(proposal!.diff.entries[0]!.signals).toEqual({ shallow: false, overload: false });
  });

  it("marks an 'added' candidate below the shallow-member floor with signals.shallow === true", async () => {
    const store = createFakeStructureStore();
    // 1 member — below DEFAULT_SHALLOW_MIN_MEMBERS (2).
    seedLatestOnly(store, ["e1"]);
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal!.diff.entries).toHaveLength(1);
    expect(proposal!.diff.entries[0]!.signals).toEqual({ shallow: true, overload: false });
  });

  it("proposes nothing (idempotent) when the candidate stably matches an existing page and isn't overload-sized", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, TENANT, { id: "p1", slug: "existing", title: "Existing", kind: "cluster", memberEntityIds: ["e1", "e2", "e3"] });
    seedLatestOnly(store, ["e1", "e2", "e3"]);
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal).toBeNull();
    expect(store.state.proposals).toHaveLength(0);
  });

  it("proposes 'merged' when a candidate's members overlap two existing non-manual pages", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, TENANT, {
      id: "p1",
      slug: "page-one",
      title: "Page One",
      kind: "cluster",
      memberEntityIds: ["e1", "e2"],
      sidebarPath: "cat/page-one",
    });
    seedPage(store.state, TENANT, { id: "p2", slug: "page-two", title: "Page Two", kind: "cluster", memberEntityIds: ["e3", "e4"] });
    seedLatestOnly(store, ["e1", "e2", "e3", "e4"]);
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.4 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal!.diff.entries).toHaveLength(1);
    expect(proposal!.diff.entries[0]).toMatchObject({ reason: "merged", previousPageIds: ["p1", "p2"], retiredSlugs: ["page-one", "page-two"] });
    // 4 merged members: neither shallow nor overload under the default floors/ceilings.
    expect(proposal!.diff.entries[0]!.signals).toEqual({ shallow: false, overload: false });
    // Full page shape: slug from the candidate id, sidebarPath inherited from
    // the FIRST matched page (matchedPages[0]), always published/reconciled.
    expect(proposal!.diff.entries[0]!.page).toMatchObject({
      slug: "community-c1",
      kind: "cluster",
      memberEntityIds: ["e1", "e2", "e3", "e4"],
      sidebarPath: "cat/page-one",
      status: "published",
      origin: "reconciled",
    });
  });

  it("blocks an entire merge when only ONE of several matched pages is manual-origin, even though the others aren't", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, TENANT, {
      id: "p1",
      slug: "pinned-one",
      title: "Pinned One",
      kind: "cluster",
      origin: "manual",
      memberEntityIds: ["e1", "e2"],
    });
    seedPage(store.state, TENANT, {
      id: "p2",
      slug: "page-two",
      title: "Page Two",
      kind: "cluster",
      origin: "reconciled",
      memberEntityIds: ["e3", "e4"],
    });
    seedLatestOnly(store, ["e1", "e2", "e3", "e4"]);
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.4 } });

    const proposal = await useCase.execute(TENANT);

    // The single manual page in the matched set suppresses the WHOLE merge
    // (FR11), not just its own slot — "some", not "every", matched page.
    expect(proposal).toBeNull();
  });

  it("flags an over-ceiling 'merged' candidate with signals.overload === true (merge never triggers a split — split only fires on a single-page match)", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, TENANT, { id: "p1", slug: "page-one", title: "Page One", kind: "cluster", memberEntityIds: ["e1", "e2"] });
    seedPage(store.state, TENANT, { id: "p2", slug: "page-two", title: "Page Two", kind: "cluster", memberEntityIds: ["e3", "e4"] });
    seedLatestOnly(store, ["e1", "e2", "e3", "e4"]);
    const useCase = new ReconcileStructure({
      structureStore: store,
      config: { window: 1, minPersistence: 0, jaccardMin: 0.4, overloadMaxMembers: 3 },
    });

    const proposal = await useCase.execute(TENANT);

    expect(proposal!.diff.entries).toHaveLength(1);
    expect(proposal!.diff.entries[0]).toMatchObject({ reason: "merged" });
    expect(proposal!.diff.entries[0]!.signals).toEqual({ shallow: false, overload: true });
  });

  it("proposes a 'split' (children + hub, FR13) when a candidate is overload-sized", async () => {
    const store = createFakeStructureStore();
    seedLatestOnly(store, ["e1", "e2", "e3", "e4", "e5"]);
    const useCase = new ReconcileStructure({
      structureStore: store,
      config: { window: 1, minPersistence: 0, jaccardMin: 0.5, overloadMaxMembers: 3 },
    });

    const proposal = await useCase.execute(TENANT);

    const splitEntries = proposal!.diff.entries.filter((e) => e.reason === "split");
    expect(splitEntries).toHaveLength(3); // 2 children (3+2 members) + 1 hub
    const hub = splitEntries.find((e) => e.page.kind === "hub");
    expect(hub).toBeDefined();
    const children = splitEntries.filter((e) => e.page.kind !== "hub");
    expect(children).toHaveLength(2);
    expect(children.every((c) => c.page.sidebarPath === hub!.page.slug)).toBe(true);
    expect(children.flatMap((c) => c.page.memberEntityIds)).toEqual(["e1", "e2", "e3", "e4", "e5"]);
    // Each child chunk (3, then 2 members) is computed against the SAME
    // overloadMaxMembers (3) that triggered the split on the parent
    // candidate — neither chunk exceeds it, so no child re-triggers overload.
    expect(children.every((c) => c.signals.overload === false)).toBe(true);
    // The hub itself carries no member-entity claims, so it gets no
    // shallow/overload rubric signals at all (an empty signals object).
    expect(hub!.signals).toEqual({});

    // Exact slugs/titles (baseSlug from the candidate id "community:c1" ->
    // "community-c1"), 1-indexed chunk numbering, and the shared write
    // metadata every split-produced page carries.
    const child1 = children.find((c) => c.page.memberEntityIds.length === 3)!;
    const child2 = children.find((c) => c.page.memberEntityIds.length === 2)!;
    expect(child1.page.slug).toBe("community-c1-1");
    expect(child1.page.title).toBe("community:c1 (1/2)");
    expect(child2.page.slug).toBe("community-c1-2");
    expect(child2.page.title).toBe("community:c1 (2/2)");
    expect(children.every((c) => c.page.status === "published" && c.page.origin === "reconciled")).toBe(true);
    expect(hub!.page.slug).toBe("community-c1-hub");
    expect(hub!.page.title).toBe("community:c1");
    // Unmatched candidate (no existing page) -> the split happens at the
    // structure root, so the hub itself has no parent sidebarPath.
    expect(hub!.page.sidebarPath).toBe("");
    expect(hub!.page.memberEntityIds).toEqual([]);
    expect(hub!.page.status).toBe("published");
    expect(hub!.page.origin).toBe("reconciled");
  });

  it("splits exactly at a chunk-size boundary without producing an empty trailing chunk", async () => {
    const store = createFakeStructureStore();
    seedLatestOnly(store, ["e1", "e2", "e3", "e4", "e5", "e6"]); // exact multiple of overloadMaxMembers (3)
    const useCase = new ReconcileStructure({
      structureStore: store,
      config: { window: 1, minPersistence: 0, jaccardMin: 0.5, overloadMaxMembers: 3 },
    });

    const proposal = await useCase.execute(TENANT);

    const splitEntries = proposal!.diff.entries.filter((e) => e.reason === "split");
    const children = splitEntries.filter((e) => e.page.kind !== "hub");
    expect(children).toHaveLength(2); // NOT 3 — no trailing empty chunk from an off-by-one
    expect(children.flatMap((c) => c.page.memberEntityIds)).toEqual(["e1", "e2", "e3", "e4", "e5", "e6"]);
  });

  it("splits a candidate matched to a single non-manual existing page, carrying its id/slug into previousPageIds/retiredSlugs and its sidebarPath onto the hub", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, TENANT, {
      id: "old-id",
      slug: "old-page",
      title: "Old Page",
      kind: "cluster",
      origin: "reconciled",
      sidebarPath: "cat/old",
      memberEntityIds: ["e1", "e2", "e3", "e4", "e5"],
    });
    seedLatestOnly(store, ["e1", "e2", "e3", "e4", "e5"]);
    const useCase = new ReconcileStructure({
      structureStore: store,
      config: { window: 1, minPersistence: 0, jaccardMin: 0.5, overloadMaxMembers: 3 },
    });

    const proposal = await useCase.execute(TENANT);

    const splitEntries = proposal!.diff.entries.filter((e) => e.reason === "split");
    const children = splitEntries.filter((e) => e.page.kind !== "hub");
    const hub = splitEntries.find((e) => e.page.kind === "hub")!;
    expect(children.every((c) => c.previousPageIds !== undefined && c.previousPageIds!.length === 1 && c.previousPageIds![0] === "old-id")).toBe(
      true,
    );
    expect(hub.retiredSlugs).toEqual(["old-page"]);
    // The matched page's OWN sidebarPath, not the root — a matched split
    // replaces that page in place, it doesn't relocate to the top level.
    expect(hub.page.sidebarPath).toBe("cat/old");
  });

  it("excludes a manual-origin (pinned) page from automatic restructuring, even when a candidate matches it", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, TENANT, {
      id: "p1",
      slug: "pinned",
      title: "Pinned",
      kind: "cluster",
      origin: "manual",
      memberEntityIds: ["e1", "e2", "e3"],
    });
    // Overload-sized so it WOULD trigger a split if not pinned.
    seedLatestOnly(store, ["e1", "e2", "e3"]);
    const useCase = new ReconcileStructure({
      structureStore: store,
      config: { window: 1, minPersistence: 0, jaccardMin: 0.5, overloadMaxMembers: 1 },
    });

    const proposal = await useCase.execute(TENANT);

    expect(proposal).toBeNull();
  });

  it("hands a manual page back to automatic candidacy once unpinned", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, TENANT, {
      id: "p1",
      slug: "unpinned-now",
      title: "Unpinned",
      kind: "cluster",
      origin: "reconciled", // already flipped back from manual by an admin action
      memberEntityIds: ["e1", "e2", "e3"],
    });
    seedLatestOnly(store, ["e1", "e2", "e3"]);
    const useCase = new ReconcileStructure({
      structureStore: store,
      config: { window: 1, minPersistence: 0, jaccardMin: 0.5, overloadMaxMembers: 1 },
    });

    const proposal = await useCase.execute(TENANT);

    expect(proposal).not.toBeNull();
    expect(proposal!.diff.entries.some((e) => e.reason === "split")).toBe(true);
  });

  it("does not mark a candidate at exactly the shallow-member floor as shallow (boundary is exclusive)", async () => {
    const store = createFakeStructureStore();
    seedLatestOnly(store, ["e1", "e2"]); // exactly DEFAULT_SHALLOW_MIN_MEMBERS (2)
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal!.diff.entries[0]!.signals).toEqual({ shallow: false, overload: false });
  });

  it("ignores an existing page whose member entities don't overlap the candidate at all", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, TENANT, { id: "p1", slug: "unrelated", title: "Unrelated", kind: "cluster", memberEntityIds: ["z1", "z2"] });
    seedLatestOnly(store, ["e1", "e2", "e3"]);
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal).not.toBeNull();
    expect(proposal!.diff.entries[0]!.reason).toBe("added");
  });

  it("matches an existing page whose Jaccard similarity sits exactly at the configured threshold (inclusive boundary)", async () => {
    const store = createFakeStructureStore();
    // intersection {e1,e2} size 2, union {e1,e2,e3,e4} size 4 -> similarity exactly 0.5.
    seedPage(store.state, TENANT, { id: "p1", slug: "half-overlap", title: "Half", kind: "cluster", memberEntityIds: ["e1", "e2", "e3", "e4"] });
    seedLatestOnly(store, ["e1", "e2"]);
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    // At-threshold is a MATCH (>=, not >) -> stable match, no diff.
    expect(proposal).toBeNull();
  });

  it("excludes existing hub-kind pages from candidate matching, even when their member entities are identical", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, TENANT, { id: "p1", slug: "some-hub", title: "Some Hub", kind: "hub", memberEntityIds: ["e1", "e2", "e3"] });
    seedLatestOnly(store, ["e1", "e2", "e3"]);
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    // A hub page never counts as an existing page to reconcile against -> the
    // candidate is still unmatched, not a stable match.
    expect(proposal).not.toBeNull();
    expect(proposal!.diff.entries[0]!.reason).toBe("added");
  });

  it("excludes existing front_door-kind pages from candidate matching, even when their member entities are identical", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, TENANT, {
      id: "p1",
      slug: "front-door",
      title: "Front Door",
      kind: "front_door",
      memberEntityIds: ["e1", "e2", "e3"],
    });
    seedLatestOnly(store, ["e1", "e2", "e3"]);
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal).not.toBeNull();
    expect(proposal!.diff.entries[0]!.reason).toBe("added");
  });
});

describe("ReconcileStructure — slug, title, and kind derivation for candidate-produced pages", () => {
  it("collapses a run of multiple non-alphanumeric characters in the candidate id into a single hyphen", async () => {
    const store = createFakeStructureStore();
    seedObservation(store.state, TENANT, {
      rerunRef: "r1",
      groupings: [{ candidateId: "foo::bar", memberEntityIds: ["e1", "e2", "e3"] }],
      signature: { nodes: [] },
    });
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal!.diff.entries[0]!.page.slug).toBe("foo-bar");
  });

  it("lowercases the candidate id and trims only leading/trailing hyphens introduced by slugification, keeping internal ones", async () => {
    const store = createFakeStructureStore();
    seedObservation(store.state, TENANT, {
      rerunRef: "r1",
      groupings: [{ candidateId: ":Alpha-Beta:", memberEntityIds: ["e1", "e2", "e3"] }],
      signature: { nodes: [] },
    });
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    const entry = proposal!.diff.entries[0]!;
    expect(entry.page.slug).toBe("alpha-beta");
    // No signature tree carries a title for this id -> falls back to the RAW
    // (un-slugified, un-lowercased) candidate id, never the computed slug.
    expect(entry.page.title).toBe(":Alpha-Beta:");
    expect(entry.page.sidebarPath).toBe("");
    expect(entry.page.status).toBe("published");
    expect(entry.page.origin).toBe("reconciled");
  });

  it("classifies a candidate id prefixed with entity: as an entity-kind page", async () => {
    const store = createFakeStructureStore();
    seedObservation(store.state, TENANT, {
      rerunRef: "r1",
      groupings: [{ candidateId: "entity:e1", memberEntityIds: ["m1", "m2", "m3"] }],
      signature: { nodes: [] },
    });
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal!.diff.entries[0]!.page.kind).toBe("entity");
    expect(proposal!.diff.entries[0]!.page.slug).toBe("entity-e1");
  });

  it("does not classify a candidate id that merely ENDS with entity: (rather than starting with it) as an entity-kind page", async () => {
    const store = createFakeStructureStore();
    seedObservation(store.state, TENANT, {
      rerunRef: "r1",
      groupings: [{ candidateId: "weird:entity:", memberEntityIds: ["m1", "m2", "m3"] }],
      signature: { nodes: [] },
    });
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal!.diff.entries[0]!.page.kind).toBe("cluster");
  });

  it("looks up the added page's title from the observation's own signature tree by candidate id", async () => {
    const store = createFakeStructureStore();
    seedObservation(store.state, TENANT, {
      rerunRef: "r1",
      groupings: [{ candidateId: "community:c1", memberEntityIds: ["e1", "e2", "e3"] }],
      signature: { nodes: [{ slug: "community:c1", title: "Alpha Community", kind: "cluster", children: [] }] },
    });
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal!.diff.entries[0]!.page.title).toBe("Alpha Community");
  });

  it("finds the title in a nested signature subtree when the candidate id isn't a top-level signature node", async () => {
    const store = createFakeStructureStore();
    seedObservation(store.state, TENANT, {
      rerunRef: "r1",
      groupings: [{ candidateId: "community:c1", memberEntityIds: ["e1", "e2", "e3"] }],
      signature: {
        nodes: [
          {
            slug: "top",
            title: "Top",
            kind: "cluster",
            children: [{ slug: "community:c1", title: "Nested Title", kind: "cluster", children: [] }],
          },
        ],
      },
    });
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal!.diff.entries[0]!.page.title).toBe("Nested Title");
  });

  it("keeps searching later sibling subtrees after an earlier sibling's subtree doesn't contain the id", async () => {
    const store = createFakeStructureStore();
    seedObservation(store.state, TENANT, {
      rerunRef: "r1",
      groupings: [{ candidateId: "community:c1", memberEntityIds: ["e1", "e2", "e3"] }],
      signature: {
        nodes: [
          {
            // Searched FIRST; its own subtree has no match, so the search
            // must fall through to the next sibling rather than stopping.
            slug: "unrelated-sibling",
            title: "Unrelated",
            kind: "cluster",
            children: [{ slug: "some-other-id", title: "Not This One", kind: "cluster", children: [] }],
          },
          {
            slug: "community:c1",
            title: "Second Sibling Match",
            kind: "cluster",
            children: [],
          },
        ],
      },
    });
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const proposal = await useCase.execute(TENANT);

    expect(proposal!.diff.entries[0]!.page.title).toBe("Second Sibling Match");
  });
});

describe("ReconcileStructure — fixed point and slug safety", () => {
  const cfg = { window: 1, minPersistence: 0, jaccardMin: 0.5, overloadMaxMembers: 3 };
  function observe(store: ReturnType<typeof createFakeStructureStore>, members: string[]) {
    seedObservation(store.state, TENANT, { rerunRef: "r1", groupings: [{ candidateId: "community:c1", memberEntityIds: members }], signature: { nodes: [] } });
  }

  it("proposes nothing for an overloaded candidate that is already realised as an approved split", async () => {
    const store = createFakeStructureStore();
    observe(store, ["e1", "e2", "e3", "e4", "e5", "e6", "e7"]);
    seedPage(store.state, TENANT, { slug: "community-c1-hub", kind: "hub" });
    seedPage(store.state, TENANT, { slug: "community-c1-1", kind: "cluster", memberEntityIds: ["e1", "e2", "e3"] });
    seedPage(store.state, TENANT, { slug: "community-c1-2", kind: "cluster", memberEntityIds: ["e4", "e5", "e6"] });
    seedPage(store.state, TENANT, { slug: "community-c1-3", kind: "cluster", memberEntityIds: ["e7"] });

    expect(await new ReconcileStructure({ structureStore: store, config: cfg }).execute(TENANT)).toBeNull();
  });

  it("still splits an oversized single matching page once", async () => {
    const store = createFakeStructureStore();
    observe(store, ["e1", "e2", "e3", "e4"]);
    seedPage(store.state, TENANT, { slug: "big", kind: "cluster", memberEntityIds: ["e1", "e2", "e3", "e4"] });

    const proposal = await new ReconcileStructure({ structureStore: store, config: cfg }).execute(TENANT);

    expect(proposal!.diff.entries.map((e) => e.page.slug)).toEqual(["community-c1-1", "community-c1-2", "community-c1-hub"]);
  });

  it("disambiguates an 'added' slug that is already a live page's slug, stably", async () => {
    const store = createFakeStructureStore();
    observe(store, ["e1", "e2", "e3"]);
    seedPage(store.state, TENANT, { slug: "community-c1", kind: "cluster", memberEntityIds: ["z1", "z2", "z3"] });
    const useCase = new ReconcileStructure({ structureStore: store, config: cfg });

    const first = await useCase.execute(TENANT);
    const second = await useCase.execute(TENANT);

    expect(first!.diff.entries[0]!.page.slug).toBe("community-c1-2");
    expect(second!.diff.entries[0]!.page.slug).toBe("community-c1-2");
  });

  it("emits no redirect when a merge reuses a retired page's slug", async () => {
    const store = createFakeStructureStore();
    observe(store, ["e1", "e2", "e3", "e4"]);
    seedPage(store.state, TENANT, { id: "p1", slug: "community-c1", kind: "cluster", memberEntityIds: ["e1", "e2"] });
    seedPage(store.state, TENANT, { id: "p2", slug: "other", kind: "cluster", memberEntityIds: ["e3", "e4"] });

    const proposal = await new ReconcileStructure({ structureStore: store, config: { ...cfg, jaccardMin: 0.4 } }).execute(TENANT);

    expect(proposal!.diff.entries[0]).toMatchObject({ reason: "merged", page: { slug: "community-c1" }, retiredSlugs: ["other"] });
  });

  it("never claims a slug that still has a stored redirect", async () => {
    const store = createFakeStructureStore();
    observe(store, ["e1", "e2", "e3"]);
    await store.writeRedirect(TENANT, { oldSlug: "community-c1", newSlug: "elsewhere" });

    const proposal = await new ReconcileStructure({ structureStore: store, config: cfg }).execute(TENANT);

    expect(proposal!.diff.entries[0]!.page.slug).toBe("community-c1-2");
  });
});
