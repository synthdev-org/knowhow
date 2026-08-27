// Unit tests for applyRerankScores (docs/plans/plan-cross-encoder-reranking.md
// Phase 3). Property-style coverage, mirroring ranking-policy.test.ts's own
// conventions: demote-never-exclude, determinism, the corrected
// full-re-sort behavior (the regression test for the bug this design
// fixes), and the boundary/contract-violation cases.

import { describe, expect, it } from "vitest";

import type { ScoredResult } from "./ranking-policy.js";
import { applyRerankScores } from "./rerank-blend.js";

function scoredResult(id: string, score: number): ScoredResult {
  return {
    ref: { type: "chunk", id },
    content: `content for ${id}`,
    score,
    factContext: null,
    summary: null,
    matchedExcerpt: null,
    conflictFlag: null,
  };
}

describe("applyRerankScores", () => {
  describe("demote-never-exclude (property: the multiplier is always > 0)", () => {
    it("keeps every blended score strictly positive for extreme raw scores (very negative, zero, very positive)", () => {
      const ranked = [scoredResult("a", 10), scoredResult("b", 5)];
      for (const rawScore of [-1000, -1, 0, 1, 1000]) {
        const result = applyRerankScores(ranked, 2, [rawScore, rawScore]);
        for (const item of result) {
          expect(item.score).toBeGreaterThan(0);
        }
      }
    });
  });

  describe("negative base scores (baseScore can be negative — pgvector cosine similarity ranges [-1, 1])", () => {
    it("demotes (never boosts) a negative score, mirroring the demotion applied to an equivalent positive score", () => {
      // Same |score| and same rawScore for both: the negative candidate's
      // blended score must move further from 0 (more negative), not toward
      // 0 — moving toward 0 would rank it ABOVE the untouched -0.3, the
      // inverse of "demote never boost".
      const ranked = [scoredResult("negative", -0.3), scoredResult("positive", 0.3)];
      const result = applyRerankScores(ranked, 2, [-5, -5]);
      const byId = new Map(result.map((r) => [r.ref.id, r.score]));

      expect(byId.get("negative")!).toBeLessThanOrEqual(-0.3);
      expect(byId.get("positive")!).toBeLessThanOrEqual(0.3);
    });

    it("keeps score at exactly 0 unchanged regardless of the raw cross-encoder score", () => {
      const ranked = [scoredResult("zero", 0)];
      const result = applyRerankScores(ranked, 1, [-1000]);
      expect(result[0]!.score).toBe(0);
    });
  });

  describe("determinism", () => {
    it("produces the identical order across repeated calls given the same inputs", () => {
      const ranked = [scoredResult("b", 9), scoredResult("a", 9), scoredResult("c", 5)];
      const rawScores = [1, 2, 0.5];

      const first = applyRerankScores(ranked, 3, rawScores).map((r) => r.ref.id);
      const second = applyRerankScores(ranked, 3, rawScores).map((r) => r.ref.id);

      expect(second).toEqual(first);
    });
  });

  describe("candidates outside the window", () => {
    it("leaves scores of entries beyond windowSize completely untouched (implicit neutral 1.0)", () => {
      const ranked = [scoredResult("a", 10), scoredResult("b", 9), scoredResult("c", 8)];
      // Only the first entry is in the window; rawScores for it is a
      // strong demotion (very negative), but "b"/"c" must be unaffected.
      const result = applyRerankScores(ranked, 1, [-1000]);
      const byId = new Map(result.map((r) => [r.ref.id, r.score]));
      expect(byId.get("b")).toBe(9);
      expect(byId.get("c")).toBe(8);
    });
  });

  // THE KEY REGRESSION TEST — the specific bug this design fixes (plan's
  // review history): an item just outside the rerank window that outscores
  // a demoted item just inside it must correctly sort above it after the
  // full re-sort, never left stranded by a partial-window-only sort spliced
  // back into an assumed-sorted remainder.
  describe("full re-sort across the window boundary (the corrected design)", () => {
    it("an item just outside the window that outscores a demoted item just inside it sorts above it", () => {
      // windowSize = 3: "top1"/"top2"/"top3" are in the window,
      // "justOutside" (score 7) and "lowest" (score 6) are not.
      const ranked = [
        scoredResult("top1", 10),
        scoredResult("top2", 9),
        scoredResult("top3", 8),
        scoredResult("justOutside", 7),
        scoredResult("lowest", 6),
      ];
      // "top1" gets crushed by an extremely negative raw score — its
      // blended score collapses toward 0, well below "justOutside"'s
      // untouched 7. "top2"/"top3" get a near-neutral raw score so they
      // stay roughly where they were (still above "justOutside").
      const rawScores = [-1000, 5, 5];

      const result = applyRerankScores(ranked, 3, rawScores);
      const order = result.map((r) => r.ref.id);

      // "top1" (demoted, was rank 1, inside the window) must now sort
      // BELOW "justOutside" (untouched, was rank 4, outside the window).
      const top1Index = order.indexOf("top1");
      const justOutsideIndex = order.indexOf("justOutside");
      expect(justOutsideIndex).toBeLessThan(top1Index);

      // Full total order still holds: strictly descending by final score.
      for (let i = 1; i < result.length; i++) {
        expect(result[i - 1]!.score).toBeGreaterThanOrEqual(result[i]!.score);
      }

      // "top1" is demoted, never excluded — it's still present and > 0.
      expect(result.some((r) => r.ref.id === "top1")).toBe(true);
      const top1 = result.find((r) => r.ref.id === "top1")!;
      expect(top1.score).toBeGreaterThan(0);
    });
  });

  describe("boundary cases", () => {
    it("handles rawScores.length === 0 with windowSize 0 (no candidates reranked)", () => {
      const ranked = [scoredResult("a", 5), scoredResult("b", 3)];
      const result = applyRerankScores(ranked, 0, []);
      expect(result.map((r) => r.ref.id)).toEqual(["a", "b"]);
      expect(result.map((r) => r.score)).toEqual([5, 3]);
    });

    it("handles an empty ranked array", () => {
      const result = applyRerankScores([], 0, []);
      expect(result).toEqual([]);
    });

    it("handles windowSize greater than ranked.length (extra rawScores entries simply unused)", () => {
      const ranked = [scoredResult("a", 5)];
      // rawScores[0] = 0 -> sigmoid(0) = 0.5 multiplier; rawScores[1]/[2]
      // have nothing to apply to (ranked has only one entry).
      const result = applyRerankScores(ranked, 3, [0, 999, 999]);
      expect(result).toHaveLength(1);
      expect(result[0]!.ref.id).toBe("a");
      expect(result[0]!.score).toBeCloseTo(2.5, 5);
    });

    it("throws when rawScores.length is FEWER than windowSize", () => {
      const ranked = [scoredResult("a", 5), scoredResult("b", 3)];
      expect(() => applyRerankScores(ranked, 2, [1])).toThrow();
    });

    it("throws when rawScores.length is MORE than windowSize", () => {
      const ranked = [scoredResult("a", 5), scoredResult("b", 3)];
      expect(() => applyRerankScores(ranked, 2, [1, 2, 3])).toThrow();
    });
  });

  // Plan-audit finding, fixed 2026-08-13: a non-finite raw score used to flow
  // silently through normalizeRawScore/demote into a NaN blended `score`,
  // which Array.prototype.sort's comparator treats as neither less-than nor
  // greater-than anything — leaving that item's position in the final order
  // unspecified rather than failing loudly like the length-mismatch case
  // already did.
  describe("non-finite raw scores", () => {
    it("throws when a raw score is NaN, naming the offending index", () => {
      const ranked = [scoredResult("a", 5), scoredResult("b", 3)];
      expect(() => applyRerankScores(ranked, 2, [1, Number.NaN])).toThrow(
        /rawScores\[1\] \(NaN\) is not a finite number/,
      );
    });

    it("throws when a raw score is +Infinity", () => {
      const ranked = [scoredResult("a", 5)];
      expect(() => applyRerankScores(ranked, 1, [Number.POSITIVE_INFINITY])).toThrow(
        /is not a finite number/,
      );
    });

    it("throws when a raw score is -Infinity", () => {
      const ranked = [scoredResult("a", 5)];
      expect(() => applyRerankScores(ranked, 1, [Number.NEGATIVE_INFINITY])).toThrow(
        /is not a finite number/,
      );
    });

    it("never produces a NaN score for any candidate once the guard passes", () => {
      const ranked = [scoredResult("a", 5), scoredResult("b", 3)];
      const result = applyRerankScores(ranked, 2, [1, -1]);
      for (const item of result) {
        expect(Number.isFinite(item.score)).toBe(true);
      }
    });
  });
});
