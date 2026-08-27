import { describe, expect, it } from "vitest";

import type { PageRecord, StructureTree } from "../domain/dtos.js";
import { buildStructureTree, topLevelDriftFraction } from "./structure-tree.js";

const NOW = "2026-07-24T00:00:00.000Z";

function page(overrides: Partial<PageRecord> & { id: string; slug: string }): PageRecord {
  return {
    tenantId: "tenant-a",
    title: overrides.title ?? overrides.slug,
    kind: "cluster",
    memberEntityIds: [],
    sidebarPath: "",
    status: "published",
    origin: "reconciled",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("buildStructureTree", () => {
  it("puts a page with no parent (sidebarPath \"\") at the top level", () => {
    const tree = buildStructureTree([page({ id: "1", slug: "pricing", title: "Pricing" })]);
    expect(tree.nodes).toHaveLength(1);
    expect(tree.nodes[0]).toMatchObject({ slug: "pricing", title: "Pricing", kind: "cluster", children: [] });
  });

  it("nests a page under its parent's slug", () => {
    const tree = buildStructureTree([
      page({ id: "1", slug: "pricing", title: "Pricing" }),
      page({ id: "2", slug: "surge", title: "Surge", sidebarPath: "pricing" }),
    ]);
    expect(tree.nodes).toHaveLength(1);
    expect(tree.nodes[0]!.children).toHaveLength(1);
    expect(tree.nodes[0]!.children[0]).toMatchObject({ slug: "surge", title: "Surge" });
  });

  it("excludes draft pages from the tree", () => {
    const tree = buildStructureTree([page({ id: "1", slug: "draft-page", status: "draft" })]);
    expect(tree.nodes).toHaveLength(0);
  });

  it("sorts siblings alphabetically by title, deterministically", () => {
    const tree = buildStructureTree([
      page({ id: "1", slug: "zebra", title: "Zebra" }),
      page({ id: "2", slug: "apple", title: "Apple" }),
    ]);
    expect(tree.nodes.map((n) => n.slug)).toEqual(["apple", "zebra"]);
  });

  it("falls back a dangling parent reference to root level instead of dropping the node", () => {
    const tree = buildStructureTree([page({ id: "1", slug: "orphan", sidebarPath: "does-not-exist" })]);
    expect(tree.nodes).toHaveLength(1);
    expect(tree.nodes[0]!.slug).toBe("orphan");
  });

  it("does not infinite-loop on a parent cycle", () => {
    const tree = buildStructureTree([
      page({ id: "1", slug: "a", sidebarPath: "b" }),
      page({ id: "2", slug: "b", sidebarPath: "a" }),
    ]);
    // Both fall back to root-level treatment somewhere in the cycle; the
    // important assertion is that this call returns at all.
    expect(tree.nodes.length).toBeGreaterThan(0);
  });

  it("treats a nested/transitive dangling parent reference as reaching root, nesting the child under its immediate parent", () => {
    // "leaf"'s immediate parent ("parent") DOES exist, so leaf passes the
    // immediate bySlug.has() guard. "parent" itself references a
    // grandparent slug that does not exist anywhere — a dangling reference
    // one hop further up the chain than the immediate-parent case covered
    // above. Per this file's reachesRoot doc comment, a dangling reference
    // anywhere in the chain is treated as reaching root, so "leaf" should
    // end up nested under "parent" (not bumped to root level itself), while
    // "parent" falls back to root level because ITS OWN immediate parent
    // reference is dangling.
    const tree = buildStructureTree([
      page({ id: "1", slug: "parent", title: "Parent", sidebarPath: "missing-grandparent" }),
      page({ id: "2", slug: "leaf", title: "Leaf", sidebarPath: "parent" }),
    ]);
    expect(tree.nodes).toHaveLength(1);
    expect(tree.nodes[0]).toMatchObject({ slug: "parent", children: [{ slug: "leaf" }] });
  });
});

describe("topLevelDriftFraction", () => {
  const treeWith = (slugs: string[]): StructureTree => ({
    nodes: slugs.map((slug) => ({ slug, title: slug, kind: "cluster", children: [] })),
  });

  it("is 0 for identical top-level slug sets", () => {
    expect(topLevelDriftFraction(treeWith(["a", "b"]), treeWith(["a", "b"]))).toBe(0);
  });

  it("is 0 for two empty trees", () => {
    expect(topLevelDriftFraction(treeWith([]), treeWith([]))).toBe(0);
  });

  it("counts an added top-level slug as drift", () => {
    expect(topLevelDriftFraction(treeWith(["a"]), treeWith(["a", "b"]))).toBeCloseTo(0.5);
  });

  it("counts a removed top-level slug as drift", () => {
    expect(topLevelDriftFraction(treeWith(["a", "b"]), treeWith(["a"]))).toBeCloseTo(0.5);
  });

  it("ignores below-top-level (child) changes entirely", () => {
    const previous: StructureTree = { nodes: [{ slug: "a", title: "A", kind: "cluster", children: [] }] };
    const next: StructureTree = {
      nodes: [{ slug: "a", title: "A", kind: "cluster", children: [{ slug: "child", title: "Child", kind: "entity", children: [] }] }],
    };
    expect(topLevelDriftFraction(previous, next)).toBe(0);
  });

  it("is full drift (1) when every previous top-level slug is gone and next has none either but previous was non-empty", () => {
    // Only BOTH sides empty short-circuits to 0 (see doc comment). One side
    // empty and the other non-empty must NOT take that short-circuit — it
    // must fall through to the real union/diff computation.
    expect(topLevelDriftFraction(treeWith(["a"]), treeWith([]))).toBe(1);
  });

  it("is full drift (1) when previous had no top-level slugs and next introduces one", () => {
    expect(topLevelDriftFraction(treeWith([]), treeWith(["a"]))).toBe(1);
  });
});
