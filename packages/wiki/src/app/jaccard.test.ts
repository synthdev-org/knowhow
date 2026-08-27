import { describe, expect, it } from "vitest";

import { bestJaccardMatch, isSameGrouping, jaccardSimilarity } from "./jaccard.js";

describe("jaccardSimilarity", () => {
  it("returns 1 for identical sets", () => {
    expect(jaccardSimilarity(["a", "b", "c"], ["a", "b", "c"])).toBe(1);
  });

  it("returns 0 for disjoint sets", () => {
    expect(jaccardSimilarity(["a", "b"], ["c", "d"])).toBe(0);
  });

  it("computes intersection-over-union for partial overlap", () => {
    // {a,b,c} ∩ {b,c,d} = {b,c} (2); {a,b,c} ∪ {b,c,d} = {a,b,c,d} (4)
    expect(jaccardSimilarity(["a", "b", "c"], ["b", "c", "d"])).toBeCloseTo(0.5);
  });

  it("is 0, not 1 or NaN, when both sets are empty", () => {
    expect(jaccardSimilarity([], [])).toBe(0);
  });

  it("is 0 when only one side is empty", () => {
    expect(jaccardSimilarity([], ["a"])).toBe(0);
  });

  it("ignores duplicate ids within a set", () => {
    expect(jaccardSimilarity(["a", "a", "b"], ["a", "b"])).toBe(1);
  });
});

describe("isSameGrouping", () => {
  it("is true at or above the threshold", () => {
    expect(isSameGrouping(["a", "b", "c"], ["a", "b", "c"], 0.75)).toBe(true);
    expect(isSameGrouping(["a", "b", "c"], ["b", "c", "d"], 0.5)).toBe(true);
  });

  it("is false below the threshold", () => {
    expect(isSameGrouping(["a", "b", "c"], ["b", "c", "d"], 0.6)).toBe(false);
  });
});

describe("bestJaccardMatch", () => {
  it("returns the entry with the highest score at or above jaccardMin", () => {
    const haystack = [
      { id: "low", memberIds: ["a", "x", "y"] },
      { id: "high", memberIds: ["a", "b", "c"] },
    ];
    const best = bestJaccardMatch(["a", "b", "c"], haystack, 0.1);
    expect(best?.id).toBe("high");
  });

  it("returns undefined when nothing clears jaccardMin", () => {
    const haystack = [{ id: "only", memberIds: ["x", "y", "z"] }];
    expect(bestJaccardMatch(["a", "b", "c"], haystack, 0.5)).toBeUndefined();
  });

  it("returns undefined against an empty haystack", () => {
    expect(bestJaccardMatch(["a"], [], 0.1)).toBeUndefined();
  });

  it("keeps the first-encountered entry when a later entry only ties its score", () => {
    // Both entries score exactly 1 (identical to the candidate) — the
    // second must not displace the first merely by tying it; only a
    // strictly higher score displaces the current leader.
    const haystack = [
      { id: "first", memberIds: ["a", "b"] },
      { id: "second", memberIds: ["a", "b"] },
    ];
    const best = bestJaccardMatch(["a", "b"], haystack, 0.1);
    expect(best?.id).toBe("first");
  });

  it("selects the sole entry whose score exactly equals jaccardMin", () => {
    // spec-wiki.md / this module's docstring: "a score exactly equal to
    // jaccardMin only wins if nothing has won yet" — the boundary case
    // must go through the tie-break branch, not be dropped.
    const haystack = [{ id: "only", memberIds: ["a", "x"] }];
    // jaccard(["a"], ["a", "x"]) = |{a}| / |{a,x}| = 1/2 = jaccardMin.
    const best = bestJaccardMatch(["a"], haystack, 0.5);
    expect(best?.id).toBe("only");
  });

  it("does not let a later entry that only ties jaccardMin override an already-selected leader", () => {
    const haystack = [
      { id: "leader", memberIds: ["a"] },
      { id: "tie-at-min", memberIds: ["a", "x"] },
    ];
    // "leader" scores 1 (identical to candidate) and wins outright on the
    // first entry; "tie-at-min" scores exactly 0.5 == jaccardMin on the
    // second entry, which must NOT override the already-selected leader.
    const best = bestJaccardMatch(["a"], haystack, 0.5);
    expect(best?.id).toBe("leader");
  });
});
