// Unit tests for the pure Louvain-style community-detection logic
// (plan-phase-5.md "Layer 4 — GraphRAG"). Fixed, small, hand-constructed
// graphs with an obviously-correct community structure — the same
// "fixed-input, known-correct-output" convention as this directory's RAPTOR
// clustering siblings (gmm.test.ts, membership.test.ts).

import { describe, expect, it } from "vitest";

import { detectCommunitiesLouvain, type WeightedEdge } from "./louvain-community-detection.js";

function sortedMembers(community: { members: string[] }): string[] {
  return [...community.members].sort();
}

describe("detectCommunitiesLouvain — degenerate input degrades rather than errors", () => {
  it("returns an empty array for zero nodes", () => {
    expect(detectCommunitiesLouvain([], [])).toEqual([]);
  });

  it("returns one singleton community for a single node with no edges", () => {
    const result = detectCommunitiesLouvain(["a"], []);
    expect(result).toEqual([{ level: 0, members: ["a"] }]);
  });

  it("returns one singleton community per node when there are no edges at all", () => {
    const result = detectCommunitiesLouvain(["a", "b", "c"], []);
    expect(result).toHaveLength(3);
    expect(result.every((c) => c.level === 0 && c.members.length === 1)).toBe(true);
    expect(new Set(result.flatMap((c) => c.members))).toEqual(new Set(["a", "b", "c"]));
  });

  it("ignores a self-loop edge and a non-positive-weight edge rather than erroring", () => {
    const edges: WeightedEdge[] = [
      { from: "a", to: "a", weight: 5 },
      { from: "a", to: "b", weight: 0 },
    ];
    const result = detectCommunitiesLouvain(["a", "b"], edges);
    // Effectively no usable edges - both nodes end up their own singleton.
    expect(result).toHaveLength(2);
  });
});

describe("detectCommunitiesLouvain — two well-separated triangles", () => {
  const edges: WeightedEdge[] = [
    { from: "a1", to: "a2", weight: 10 },
    { from: "a2", to: "a3", weight: 10 },
    { from: "a1", to: "a3", weight: 10 },
    { from: "b1", to: "b2", weight: 10 },
    { from: "b2", to: "b3", weight: 10 },
    { from: "b1", to: "b3", weight: 10 },
  ];
  const nodeIds = ["a1", "a2", "a3", "b1", "b2", "b3"];

  it("finds exactly the two disjoint triangles as level-0 communities, with no level-1 output", () => {
    const result = detectCommunitiesLouvain(nodeIds, edges);
    const level0 = result.filter((c) => c.level === 0);
    expect(level0).toHaveLength(2);
    const memberSets = level0.map(sortedMembers).sort();
    expect(memberSets).toEqual([
      ["a1", "a2", "a3"],
      ["b1", "b2", "b3"],
    ]);
    // Two communities from six nodes is already the coarsest non-trivial
    // split - a second level would just re-find the same 2-way partition
    // (level0Groups.length(2) is not < level1SuperGroups.length(2)), so no
    // level-1 output is expected.
    expect(result.some((c) => c.level === 1)).toBe(false);
  });

  it("is not fooled by a weak bridge between the two triangles", () => {
    const withBridge = [...edges, { from: "a1", to: "b1", weight: 1 }];
    const result = detectCommunitiesLouvain(nodeIds, withBridge);
    const level0 = result.filter((c) => c.level === 0);
    expect(level0).toHaveLength(2);
    const memberSets = level0.map(sortedMembers).sort();
    expect(memberSets).toEqual([
      ["a1", "a2", "a3"],
      ["b1", "b2", "b3"],
    ]);
  });
});

describe("detectCommunitiesLouvain — hierarchical structure produces a coarser level 1", () => {
  // Two "super-groups", each built from two tight triangles (weight 10 per
  // edge) joined by a full, evenly-distributed bridge (every node in one
  // triangle connects to every node in the other, weight 4 each - spreading
  // the inter-community pull evenly across all three members avoids one
  // single bridge edge distorting a single node's own level-0 decision, the
  // documented reason a single-edge bridge doesn't reliably reproduce this
  // hierarchy under plain modularity optimization - this shape does, and
  // does so with comfortable margin, e.g. per-edge weight 3-5 all converge
  // to the same two-level result; weight 6 already starts merging at level
  // 0 instead, which is the expected "resolution limit" behavior of greedy
  // modularity optimization, not a bug). Zero edges between the two
  // super-groups. Expect level 0 to find all four triangles, and level 1 to
  // coarsen each bridged pair into one super-group each, leaving 2 broader
  // communities.
  const tightEdges = (nodes: [string, string, string]): WeightedEdge[] => [
    { from: nodes[0], to: nodes[1], weight: 10 },
    { from: nodes[1], to: nodes[2], weight: 10 },
    { from: nodes[0], to: nodes[2], weight: 10 },
  ];
  const fullBridge = (left: [string, string, string], right: [string, string, string]): WeightedEdge[] =>
    left.flatMap((from) => right.map((to) => ({ from, to, weight: 4 })));
  const edges: WeightedEdge[] = [
    ...tightEdges(["a1", "a2", "a3"]),
    ...tightEdges(["b1", "b2", "b3"]),
    ...fullBridge(["a1", "a2", "a3"], ["b1", "b2", "b3"]),
    ...tightEdges(["c1", "c2", "c3"]),
    ...tightEdges(["d1", "d2", "d3"]),
    ...fullBridge(["c1", "c2", "c3"], ["d1", "d2", "d3"]),
  ];
  const nodeIds = ["a1", "a2", "a3", "b1", "b2", "b3", "c1", "c2", "c3", "d1", "d2", "d3"];

  it("finds four leaf communities at level 0", () => {
    const result = detectCommunitiesLouvain(nodeIds, edges);
    const level0 = result.filter((c) => c.level === 0);
    expect(level0).toHaveLength(4);
    const memberSets = level0.map(sortedMembers).sort();
    expect(memberSets).toEqual(
      [
        ["a1", "a2", "a3"],
        ["b1", "b2", "b3"],
        ["c1", "c2", "c3"],
        ["d1", "d2", "d3"],
      ].sort(),
    );
  });

  it("coarsens the bridged pairs into two broader communities at level 1", () => {
    const result = detectCommunitiesLouvain(nodeIds, edges);
    const level1 = result.filter((c) => c.level === 1);
    expect(level1).toHaveLength(2);
    const memberSets = level1.map(sortedMembers).sort();
    expect(memberSets).toEqual(
      [
        ["a1", "a2", "a3", "b1", "b2", "b3"],
        ["c1", "c2", "c3", "d1", "d2", "d3"],
      ].sort(),
    );
  });

  it("does not compute a level 1 at all when maxLevels is 1", () => {
    const result = detectCommunitiesLouvain(nodeIds, edges, 1);
    expect(result.every((c) => c.level === 0)).toBe(true);
  });
});

describe("detectCommunitiesLouvain — edges referencing a node id outside nodeIds degrade rather than crash", () => {
  it("does not throw when an edge points at a node id that isn't in nodeIds", () => {
    // "c" is never listed in nodeIds - buildAdjacency's internal adjacency map
    // is only pre-populated for known node ids, so recording weight against an
    // unlisted id must fall back to creating that entry on demand instead of
    // dereferencing a missing map row.
    expect(() => detectCommunitiesLouvain(["a", "b"], [{ from: "a", to: "c", weight: 5 }])).not.toThrow();
  });

  it("keeps a and b as separate singletons when their only edges point at an unknown node", () => {
    const result = detectCommunitiesLouvain(["a", "b"], [{ from: "a", to: "c", weight: 5 }]);
    expect(result).toHaveLength(2);
    expect(result.every((c) => c.level === 0 && c.members.length === 1)).toBe(true);
  });
});

describe("detectCommunitiesLouvain — self-loops and non-positive-weight edges never influence level-0 modularity decisions", () => {
  // A hub node "a" weakly bridges two well-separated triangles. A correctly
  // ignored self-loop on "a" (positive weight, so it would only matter if the
  // `edge.from === edge.to` half of the skip condition were broken) and a
  // correctly ignored negative-weight edge from "a" (so it would only matter
  // if the `edge.weight <= 0` half were broken) are both large enough that,
  // if either were wrongly folded into the adjacency, they would swing "a"'s
  // decision away from joining the b-triangle.
  const baseEdges: WeightedEdge[] = [
    { from: "b1", to: "b2", weight: 10 },
    { from: "b2", to: "b3", weight: 10 },
    { from: "b1", to: "b3", weight: 10 },
    { from: "c1", to: "c2", weight: 10 },
    { from: "c2", to: "c3", weight: 10 },
    { from: "c1", to: "c3", weight: 10 },
    { from: "a", to: "b1", weight: 2 },
    { from: "a", to: "c1", weight: 2 },
  ];
  const nodeIds = ["a", "b1", "b2", "b3", "c1", "c2", "c3"];

  it("still joins the b-triangle when a self-loop and a negative-weight edge are both present and correctly ignored", () => {
    const withGarbage: WeightedEdge[] = [
      ...baseEdges,
      { from: "a", to: "a", weight: 5 },
      { from: "a", to: "b2", weight: -1 },
    ];
    const result = detectCommunitiesLouvain(nodeIds, withGarbage);
    const level0 = result.filter((c) => c.level === 0);
    const memberSets = level0.map(sortedMembers).sort();
    expect(memberSets).toEqual(
      [
        ["a", "b1", "b2", "b3"],
        ["c1", "c2", "c3"],
      ].sort(),
    );
  });
});

describe("detectCommunitiesLouvain — self-loops, non-positive edges, and unknown-node edges are also ignored while re-deriving the coarsened super-graph", () => {
  // Same "two bridged pairs of triangles" shape as the hierarchical-structure
  // describe block above, but this time the garbage edges are large enough to
  // flip the level-1 outcome (the a-group no longer joins the b-group) if the
  // super-graph construction (which re-walks the ORIGINAL edge list, a
  // separate code path from level 0's) fails to skip them.
  const tightEdges = (nodes: [string, string, string]): WeightedEdge[] => [
    { from: nodes[0], to: nodes[1], weight: 10 },
    { from: nodes[1], to: nodes[2], weight: 10 },
    { from: nodes[0], to: nodes[2], weight: 10 },
  ];
  const fullBridge = (left: [string, string, string], right: [string, string, string]): WeightedEdge[] =>
    left.flatMap((from) => right.map((to) => ({ from, to, weight: 4 })));
  const baseEdges: WeightedEdge[] = [
    ...tightEdges(["a1", "a2", "a3"]),
    ...tightEdges(["b1", "b2", "b3"]),
    ...fullBridge(["a1", "a2", "a3"], ["b1", "b2", "b3"]),
    ...tightEdges(["c1", "c2", "c3"]),
    ...tightEdges(["d1", "d2", "d3"]),
    ...fullBridge(["c1", "c2", "c3"], ["d1", "d2", "d3"]),
  ];
  const nodeIds = ["a1", "a2", "a3", "b1", "b2", "b3", "c1", "c2", "c3", "d1", "d2", "d3"];
  const expectedLevel1 = [
    ["a1", "a2", "a3", "b1", "b2", "b3"],
    ["c1", "c2", "c3", "d1", "d2", "d3"],
  ].sort();

  it("still coarsens the bridged pairs when a large self-loop is present among the original edges", () => {
    const withSelfLoop: WeightedEdge[] = [...baseEdges, { from: "a1", to: "a1", weight: 1000 }];
    const result = detectCommunitiesLouvain(nodeIds, withSelfLoop);
    const level1 = result.filter((c) => c.level === 1);
    expect(level1.map(sortedMembers).sort()).toEqual(expectedLevel1);
  });

  it("still coarsens the bridged pairs when a large negative-weight edge is present among the original edges", () => {
    const withNegativeEdge: WeightedEdge[] = [...baseEdges, { from: "a1", to: "b2", weight: -1000 }];
    const result = detectCommunitiesLouvain(nodeIds, withNegativeEdge);
    const level1 = result.filter((c) => c.level === 1);
    expect(level1.map(sortedMembers).sort()).toEqual(expectedLevel1);
  });

  it("does not throw and still coarsens the bridged pairs when an edge points at an unknown node (unknown as `to`)", () => {
    const withOrphanTo: WeightedEdge[] = [...baseEdges, { from: "a1", to: "zzz", weight: 1000 }];
    expect(() => detectCommunitiesLouvain(nodeIds, withOrphanTo)).not.toThrow();
    const level1 = detectCommunitiesLouvain(nodeIds, withOrphanTo).filter((c) => c.level === 1);
    expect(level1.map(sortedMembers).sort()).toEqual(expectedLevel1);
  });

  it("does not throw and still coarsens the bridged pairs when an edge points at an unknown node (unknown as `from`)", () => {
    const withOrphanFrom: WeightedEdge[] = [...baseEdges, { from: "zzz", to: "a1", weight: 1000 }];
    expect(() => detectCommunitiesLouvain(nodeIds, withOrphanFrom)).not.toThrow();
    const level1 = detectCommunitiesLouvain(nodeIds, withOrphanFrom).filter((c) => c.level === 1);
    expect(level1.map(sortedMembers).sort()).toEqual(expectedLevel1);
  });
});

describe("detectCommunitiesLouvain — level-1 super-node degree correctly discourages coarsening a weak bridge", () => {
  // Same bridged-pairs shape, but with the bridge weight lowered from 4 to 1
  // per edge. At this weight the level-1 modularity penalty from each
  // super-node's own (correctly computed) degree - fed by its internal
  // triangle edges collapsing into a doubled self-loop, and by the sum of the
  // super-graph's edge weights - is enough to keep the two triangles from
  // coarsening. This is the sensitive case: if the self-loop weight is
  // dropped, doubled incorrectly, or the super-node degree sum is broken
  // (zeroed, negated, or short-circuited to zero), the missing/rescaled
  // penalty makes the bridge look worth taking and the pairs wrongly coarsen.
  const tightEdges = (nodes: [string, string, string]): WeightedEdge[] => [
    { from: nodes[0], to: nodes[1], weight: 10 },
    { from: nodes[1], to: nodes[2], weight: 10 },
    { from: nodes[0], to: nodes[2], weight: 10 },
  ];
  const weakBridge = (left: [string, string, string], right: [string, string, string]): WeightedEdge[] =>
    left.flatMap((from) => right.map((to) => ({ from, to, weight: 1 })));
  const edges: WeightedEdge[] = [
    ...tightEdges(["a1", "a2", "a3"]),
    ...tightEdges(["b1", "b2", "b3"]),
    ...weakBridge(["a1", "a2", "a3"], ["b1", "b2", "b3"]),
    ...tightEdges(["c1", "c2", "c3"]),
    ...tightEdges(["d1", "d2", "d3"]),
    ...weakBridge(["c1", "c2", "c3"], ["d1", "d2", "d3"]),
  ];
  const nodeIds = ["a1", "a2", "a3", "b1", "b2", "b3", "c1", "c2", "c3", "d1", "d2", "d3"];

  it("does not coarsen the bridged pairs when the bridge is too weak relative to each super-node's own degree", () => {
    const result = detectCommunitiesLouvain(nodeIds, edges);
    expect(result.some((c) => c.level === 1)).toBe(false);
  });
});

describe("detectCommunitiesLouvain — tie-breaking between equally good candidate communities", () => {
  it("keeps the later-evaluated candidate community when two candidates have exactly equal modularity gain", () => {
    // "a" is symmetric between the b-pair and the d-pair: identical internal
    // pair weight, identical bridge weight to "a". The two candidate gains
    // are mathematically exactly equal, so this pins down the tie-break rule
    // (strict `>` keeps the first max found; `>=` would instead keep
    // whichever candidate is evaluated last) as an observable contract.
    const edges: WeightedEdge[] = [
      { from: "b", to: "c", weight: 10 },
      { from: "d", to: "e", weight: 10 },
      { from: "a", to: "b", weight: 3 },
      { from: "a", to: "d", weight: 3 },
    ];
    const result = detectCommunitiesLouvain(["a", "b", "c", "d", "e"], edges);
    const level0 = result.filter((c) => c.level === 0);
    const memberSets = level0.map(sortedMembers).sort();
    expect(memberSets).toEqual([["a", "b", "c"], ["d", "e"]].sort());
  });
});

describe("detectCommunitiesLouvain — a skipped zero-weight edge must never register as an adjacency entry", () => {
  // A zero-weight edge contributes zero to every degree/gain magnitude either
  // way, so it can never numerically outscore a real option (proven: at
  // least one real candidate always has non-negative modularity gain, so a
  // zero-weight "phantom" can only ever tie, never strictly win). The
  // observable way a wrongly-processed zero-weight edge leaks through is
  // insertion order: `addWeight` accumulates into whatever Map entry already
  // exists for a neighbor, so if a zero-weight edge is skipped (correct) a
  // node's adjacency row gets its neighbor keys inserted in a different
  // order than if the zero-weight edge were wrongly recorded first. Since
  // tied candidates are resolved by "first inserted wins" (strict `>`, see
  // the tie-breaking describe block above), an earlier phantom insertion can
  // flip which of two exactly-tied real candidates wins - with the exact
  // same final numeric gains either way. This pins down "skip" as meaning
  // "never touches adjacency at all", not just "never changes its weight".
  it("does not let a skipped zero-weight edge reorder a tied base-level decision", () => {
    // "a" is symmetric between joining "b" (weight 3) or "d" (weight 3),
    // exactly as in the tie-breaking test above - but this time a zero-weight
    // a-d edge is listed FIRST, before the real a-b edge. If it were wrongly
    // recorded (even at weight 0), it would insert "d" into a's adjacency row
    // before "b" ever gets inserted by the real a-b edge, flipping the
    // tie-break to "d" instead of "b".
    const edges: WeightedEdge[] = [
      { from: "a", to: "d", weight: 0 },
      { from: "b", to: "c", weight: 10 },
      { from: "d", to: "e", weight: 10 },
      { from: "a", to: "b", weight: 3 },
      { from: "a", to: "d", weight: 3 },
    ];
    const result = detectCommunitiesLouvain(["a", "b", "c", "d", "e"], edges);
    const level0 = result.filter((c) => c.level === 0);
    const memberSets = level0.map(sortedMembers).sort();
    expect(memberSets).toEqual([["a", "b", "c"], ["d", "e"]].sort());
  });

  it("does not let a skipped zero-weight edge reorder a tied level-1 coarsening decision", () => {
    // Same tie-break-via-insertion-order shape, but this time the phantom
    // zero-weight edge sits in the ORIGINAL edge list re-walked while
    // deriving the level-1 super-graph (a separate code path from level 0's
    // own adjacency build) - group "A" is symmetric between coarsening into
    // "B" or "C" (identical full-bridge weight to each), with an unrelated
    // "X"-"Y" pair present purely to supply enough total graph mass for the
    // bridge to clear the coarsening threshold. A zero-weight edge from A to
    // C, listed first, would - if wrongly recorded - insert C into A's
    // super-adjacency row before the real A-B bridge edges do, flipping which
    // of the two equally-strong bridges A coarsens into.
    const tri = (nodes: [string, string, string]): WeightedEdge[] => [
      { from: nodes[0], to: nodes[1], weight: 10 },
      { from: nodes[1], to: nodes[2], weight: 10 },
      { from: nodes[0], to: nodes[2], weight: 10 },
    ];
    const fullBridge = (left: [string, string, string], right: [string, string, string]): WeightedEdge[] =>
      left.flatMap((from) => right.map((to) => ({ from, to, weight: 4 })));
    const groupA: [string, string, string] = ["a1", "a2", "a3"];
    const groupB: [string, string, string] = ["b1", "b2", "b3"];
    const groupC: [string, string, string] = ["c1", "c2", "c3"];
    const groupX: [string, string, string] = ["x1", "x2", "x3"];
    const groupY: [string, string, string] = ["y1", "y2", "y3"];
    const edges: WeightedEdge[] = [
      { from: "a1", to: "c1", weight: 0 },
      ...tri(groupA),
      ...tri(groupB),
      ...tri(groupC),
      ...tri(groupX),
      ...tri(groupY),
      ...fullBridge(groupA, groupB),
      ...fullBridge(groupA, groupC),
      ...fullBridge(groupX, groupY),
    ];
    const nodeIds = [...groupA, ...groupB, ...groupC, ...groupX, ...groupY];
    const result = detectCommunitiesLouvain(nodeIds, edges, 2);
    const level1 = result.filter((c) => c.level === 1);
    const memberSets = level1.map(sortedMembers).sort();
    expect(memberSets).toEqual(
      [
        [...groupA, ...groupB].sort(),
        [...groupC].sort(),
        [...groupX, ...groupY].sort(),
      ].sort(),
    );
  });
});

describe("detectCommunitiesLouvain — a node's own community total degree is read as zero only when truly absent, not when merely falsy-adjacent", () => {
  // `communityTotalDegree.get(currentComm) ?? 0` must fall back to 0 only
  // when the community genuinely has no recorded total degree yet - not
  // whenever the recorded value happens to be non-zero. A graph where a node
  // is evaluated while its current community already carries real degree
  // from other members (i.e. it is not evaluated as a fresh singleton)
  // exercises the non-zero branch of that read and pins its exact value down
  // through the resulting community split.
  it("produces the correct split when a node's current community already carries nonzero total degree from other members", () => {
    const nodeIds = ["n8", "n12", "n13", "n15", "n16", "n18"];
    const edges: WeightedEdge[] = [
      { from: "n8", to: "n13", weight: 12 },
      { from: "n12", to: "n13", weight: 9 },
      { from: "n12", to: "n13", weight: 5 },
      { from: "n12", to: "n15", weight: 12 },
      { from: "n13", to: "n15", weight: 10 },
      { from: "n16", to: "n18", weight: 12 },
    ];
    const result = detectCommunitiesLouvain(nodeIds, edges, 1);
    const level0 = result.filter((c) => c.level === 0);
    const memberSets = level0.map(sortedMembers).sort();
    expect(memberSets).toEqual(
      [
        ["n12", "n13", "n15", "n8"],
        ["n16", "n18"],
      ].sort(),
    );
  });
});
