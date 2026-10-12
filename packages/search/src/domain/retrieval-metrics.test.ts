// Unit tests for retrieval-metrics.ts (docs/plans/plan-workstream-2.md
// Phase 2). Every expected value below is HAND-COMPUTED from the metric
// definitions recorded in that file's header (linear-gain DCG,
// gain_i / log2(position_i + 1) with 1-based positions; fixed-k precision;
// full-judged-set ideal DCG), not derived from the implementation — the
// plan's own test standard: "hand-computed recall/NDCG on small cases,
// binary vs graded NDCG divergence, perfect and zero-relevance boundaries,
// determinism".
//
// Two constants recur (log2 to 16 significant places):
//   1/log2(3) = 0.6309297535714574  (the position-2 discount term)
//   1/log2(4) = 0.5                 (the position-3 discount term)

import { describe, expect, it } from "vitest";

import { ndcgAtK, precisionAtK, recallAtK, reciprocalRank } from "./retrieval-metrics.js";

describe("precisionAtK", () => {
  it("divides by the FIXED k, never by ranked.length (the exactness constraint the harness depends on)", () => {
    // One hit in a one-result page against k=10 must read 0.1, and two hits
    // in a two-result page 0.2 — the replaced tools/golden-set-search-eval.ts
    // local divided by SEARCH_LIMIT (= 10) unconditionally, so a short page
    // reads as LOW precision, never as a diluted denominator (2/2 would read
    // 1.0).
    expect(precisionAtK(["a"], new Set(["a"]), 10)).toBe(0.1);
    expect(precisionAtK(["a", "b"], new Set(["a", "b"]), 10)).toBe(0.2);
  });

  it("counts hits among the top-k only", () => {
    expect(precisionAtK(["a", "x", "b", "y"], new Set(["a", "b"]), 4)).toBe(0.5);
  });

  it("ignores relevant labels ranked beyond k", () => {
    // The only relevant doc sits at position 11 — outside the window.
    const ranked = ["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "a"];
    expect(precisionAtK(ranked, new Set(["a"]), 10)).toBe(0);
  });

  it("is 1 for a perfect top-k and 0 for zero hits", () => {
    expect(precisionAtK(["a", "b", "c"], new Set(["a", "b", "c"]), 3)).toBe(1);
    expect(precisionAtK(["x", "y", "z"], new Set(["a", "b", "c"]), 3)).toBe(0);
  });

  it("throws on a non-positive or fractional k (a fabricated 0/NaN would poison a gate comparison)", () => {
    expect(() => precisionAtK(["a"], new Set(["a"]), 0)).toThrow(/k \(0\) must be a positive integer/);
    expect(() => precisionAtK(["a"], new Set(["a"]), -1)).toThrow(/must be a positive integer/);
    expect(() => precisionAtK(["a"], new Set(["a"]), 2.5)).toThrow(/must be a positive integer/);
  });
});

describe("recallAtK", () => {
  it("is hits within the top-k over the size of the judged set (hand: 3 of 4 judged docs found)", () => {
    const ranked = ["a", "x", "b", "y", "c", "f6", "f7", "f8", "f9", "f10"];
    expect(recallAtK(ranked, new Set(["a", "b", "c", "d"]), 10)).toBe(0.75);
  });

  it("does not count judged docs ranked beyond k", () => {
    const ranked = ["a", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "b"];
    expect(recallAtK(ranked, new Set(["a", "b"]), 10)).toBe(0.5);
  });

  it("is 1 when every judged doc is retrieved within k, and 0 when nothing relevant is retrieved", () => {
    expect(recallAtK(["b", "a", "x"], new Set(["a", "b"]), 10)).toBe(1);
    expect(recallAtK(["x", "y", "z"], new Set(["a"]), 10)).toBe(0);
  });

  it("is 0 (never NaN) for an empty judged set — no free recall credit", () => {
    expect(recallAtK(["x", "y"], new Set(), 10)).toBe(0);
  });

  it("is 0 for an empty ranked list with a non-empty judged set", () => {
    expect(recallAtK([], new Set(["a"]), 10)).toBe(0);
  });

  it("throws on a non-positive or fractional k", () => {
    expect(() => recallAtK(["a"], new Set(["a"]), 0)).toThrow(/must be a positive integer/);
  });
});

describe("reciprocalRank", () => {
  // Verbatim move of the replaced tools/golden-set-search-eval.ts local
  // (lines 294-297) — these cases pin its exact semantics.
  it("is 1 for a hit at rank 1, 1/2 at rank 2, 1/3 at rank 3", () => {
    expect(reciprocalRank(["a"], new Set(["a"]))).toBe(1);
    expect(reciprocalRank(["x", "a"], new Set(["a"]))).toBe(0.5);
    expect(reciprocalRank(["x", "y", "a"], new Set(["a"]))).toBeCloseTo(1 / 3, 15);
  });

  it("counts only the FIRST relevant hit — later relevant labels never change the value", () => {
    expect(reciprocalRank(["x", "a", "b"], new Set(["a", "b"]))).toBe(0.5);
  });

  it("is 0 when no judged-relevant label appears, including for an empty ranked list", () => {
    expect(reciprocalRank(["x", "y", "z"], new Set(["a"]))).toBe(0);
    expect(reciprocalRank([], new Set(["a"]))).toBe(0);
  });
});

describe("ndcgAtK", () => {
  it("is exactly 1 for a perfect binary ranking of the full judged set", () => {
    // DCG = 1/1 + 1/log2(3) + 1/2; ideal over the full judged set is the
    // same sum → ratio exactly 1.
    expect(ndcgAtK(["a", "b", "c"], new Set(["a", "b", "c"]), 3)).toBeCloseTo(1, 12);
  });

  it("hand case: [x, a] against judged {a, b} at k=2 scores 1/log2(3) over (1 + 1/log2(3)) ≈ 0.38685", () => {
    // DCG  = gain(x)=0 at rank 1, gain(a)=1/log2(3) at rank 2 → 0.63092975
    // IDCG = judged gains [1, 1] → 1/1 + 1/log2(3) = 1.63092975
    // NDCG = 0.63092975 / 1.63092975 = 0.38685281
    expect(ndcgAtK(["x", "a"], new Set(["a", "b"]), 2)).toBeCloseTo(0.38685, 4);
  });

  it("cuts the ideal ranking at k too — judged docs beyond the ideal top-k contribute nothing", () => {
    // Judged {a,b,c}; ideal gains [1,1,1] cut at k=2 → IDCG = 1 + 1/log2(3).
    expect(ndcgAtK(["x", "a"], new Set(["a", "b", "c"]), 2)).toBeCloseTo(0.38685, 4);
  });

  it("binary vs graded divergence: the same order reads perfect binary but ≈0.79671 graded", () => {
    // Judged {a, b}, grades {a: 3, b: 1}, ranked [b, a], k=2.
    // Binary: both retrieved, DCG = IDCG = 1 + 1/log2(3) → exactly 1.
    // Graded: DCG  = gain(b)=1 at rank 1 + gain(a)=3/log2(3) = 2.89278926
    //         IDCG = ideal order [3, 1]: 3/1 + 1/log2(3) = 3.63092975
    //         NDCG = 2.89278926 / 3.63092975 = 0.79670759
    const relevant = new Set(["a", "b"]);
    const grades = new Map([
      ["a", 3],
      ["b", 1],
    ]);
    expect(ndcgAtK(["b", "a"], relevant, 2)).toBeCloseTo(1, 12);
    expect(ndcgAtK(["b", "a"], relevant, 2, grades)).toBeCloseTo(0.79671, 4);
  });

  it("a judged doc with no grade-map entry defaults to binary gain 1 — in DCG and in the ideal", () => {
    // Judged {a, b}, grades {a: 2} only. ranked [a, b], k=2:
    // DCG = 2/1 + 1/log2(3); IDCG = [2, 1] → 2 + 1/log2(3) → ratio 1.
    // (If the unmapped doc defaulted to 0 instead, IDCG would be 2 and the
    // ratio would read an impossible 1.31546 — this test pins the default.)
    const grades = new Map([["a", 2]]);
    expect(ndcgAtK(["a", "b"], new Set(["a", "b"]), 2, grades)).toBeCloseTo(1, 12);
  });

  it("an explicit grade of 0 marks a judged-but-not-relevant doc: it earns nothing and holds no ideal slot", () => {
    // Judged {a, b}, grades {a: 0, b: 1}. ranked [a, b], k=2:
    // DCG = 0 + 1/log2(3) = 0.63092975; IDCG = [1, 0] → 1 + 0 = 1.
    const grades = new Map([
      ["a", 0],
      ["b", 1],
    ]);
    expect(ndcgAtK(["a", "b"], new Set(["a", "b"]), 2, grades)).toBeCloseTo(0.63093, 4);
  });

  it("is exactly 1 for a perfect graded ranking (ideal order matches the retrieved order)", () => {
    const grades = new Map([
      ["a", 3],
      ["b", 2],
    ]);
    expect(ndcgAtK(["a", "b"], new Set(["a", "b"]), 2, grades)).toBeCloseTo(1, 12);
  });

  it("is 0 when nothing relevant is retrieved, and 0 (never NaN) for an empty judged set", () => {
    expect(ndcgAtK(["x", "y", "z"], new Set(["a"]), 3)).toBe(0);
    expect(ndcgAtK(["x", "y", "z"], new Set(), 3)).toBe(0);
    expect(ndcgAtK([], new Set(["a"]), 3)).toBe(0);
  });

  it("never exceeds 1 even when an explicit grade would inflate the retrieved DCG", () => {
    // The 1.31546 failure mode from the default-gain test above, asserted
    // positively: the ideal always dominates the retrieved prefix.
    const grades = new Map([["a", 2]]);
    const value = ndcgAtK(["a", "b"], new Set(["a", "b"]), 2, grades);
    expect(value).toBeLessThanOrEqual(1);
  });

  it("throws on a non-finite or negative grade (a NaN gain would silently poison a gate comparison)", () => {
    const relevant = new Set(["a"]);
    expect(() => ndcgAtK(["a"], relevant, 1, new Map([["a", Number.NaN]]))).toThrow(
      /grade for judged doc "a" \(NaN\) must be a finite non-negative number/,
    );
    expect(() => ndcgAtK(["a"], relevant, 1, new Map([["a", -1]]))).toThrow(/must be a finite non-negative number/);
  });

  it("throws on a non-positive or fractional k", () => {
    expect(() => ndcgAtK(["a"], new Set(["a"]), 0)).toThrow(/must be a positive integer/);
  });

  it("is deterministic: identical inputs produce bit-identical outputs across repeated calls", () => {
    const relevant = new Set(["a", "b", "c"]);
    const ranked = ["x", "a", "y", "b", "c"];
    const grades = new Map([
      ["a", 2],
      ["b", 1],
      ["c", 3],
    ]);
    const first = ndcgAtK(ranked, relevant, 5, grades);
    const second = ndcgAtK(ranked, relevant, 5, grades);
    expect(second).toBe(first);
    // And the same ranking under every metric stays inside [0, 1].
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThanOrEqual(1);
  });
});
