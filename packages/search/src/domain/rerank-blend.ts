// Pure blend logic for stage 4.5 (Rerank) of the Search pipeline
// (docs/plans/plan-cross-encoder-reranking.md Phase 3). No I/O, no port
// calls — same "pure domain logic" posture as ranking-policy.ts, unit-tested
// the same way (rerank-blend.test.ts).
//
// Corrected design from this plan's first review pass: the original design
// normalized each raw cross-encoder score to a `(0, 1)` multiplier and
// re-sorted only the first `rawScores.length` entries before splicing them
// back into the still-sorted-by-old-scores remainder — but since the
// multiplier can only ever demote (never boost) a score, a demoted item just
// inside the window can end up scoring *below* an untouched item just
// outside it, breaking spec-search.md's normative total order at exactly
// the window boundary. Fixed by never assuming partial-array sortedness:
// blend the first `windowSize` entries' scores in place, leave the rest
// untouched, then re-sort the WHOLE array with `compareScoredResults` — one
// O(n log n) sort over <=500 candidates, negligible against the NFR budget,
// and correct regardless of where the window boundary falls.
import { compareScoredResults, type ScoredResult } from "./ranking-policy.js";

/**
 * Draft v1 constants for normalizing a raw cross-encoder score into a `(0, 1)`
 * blend multiplier (not env-configurable — plan's explicit scope note; this
 * module's one caller, search/app's `Search`, always uses these values, so
 * they're read directly rather than threaded as a parameter). Sigmoid is the
 * documented default: it is defined on the whole real line, so ANY raw score
 * — regardless of the reranker model's own output range — maps to a strictly
 * positive multiplier, never 0 (the "demote never exclude" rule this whole
 * module exists to uphold).
 */
const SIGMOID_STEEPNESS = 1; // `k` in `1 / (1 + e^(-k * (x - midpoint)))`
const SIGMOID_MIDPOINT = 0; // `x0` — the raw score that maps to a 0.5 multiplier

// A sufficiently negative `(rawScore - midpoint)` underflows the sigmoid to
// exactly 0.0 in IEEE-754 double precision (`Math.exp` overflows to
// `Infinity`, and `1 / (1 + Infinity)` is `0`, not merely "very small") —
// mathematically the sigmoid's range is the open interval (0, 1), but
// floating point can't represent every point in it. Floored at this tiny
// constant so the "demote never exclude" guarantee holds structurally,
// exactly like every RankingPolicy weight table's own always-positive
// entries, rather than depending on floating-point luck for extreme
// cross-encoder outputs.
const MIN_MULTIPLIER = 1e-6;

// Strictly in (0, 1) for any finite input — the "never 0" guarantee.
function normalizeRawScore(rawScore: number): number {
  const sigmoid = 1 / (1 + Math.exp(-SIGMOID_STEEPNESS * (rawScore - SIGMOID_MIDPOINT)));
  return Math.max(sigmoid, MIN_MULTIPLIER);
}

// `score`'s only contractual property (spec-search.md decision 15, threaded
// through from `baseScore`) is monotone-higher-is-better — it is NOT
// guaranteed non-negative (pgvector cosine similarity ranges over [-1, 1],
// index-query-filters.ts's `baseScoreFromCosineDistance`). A `multiplier` in
// (0, 1) only demotes a POSITIVE score by multiplying (shrinks toward 0); for
// a NEGATIVE score, multiplying by the same fraction shrinks its magnitude
// instead, moving it toward 0 from below — an increase, i.e. a boost, the
// exact inverse of "demote never boost". Dividing a negative score by
// `multiplier` (a fraction < 1) increases its magnitude instead, correctly
// demoting it further from 0. Continuous at `score === 0` (both branches
// yield 0) and identical to the old always-multiply behavior whenever
// `score` is non-negative.
function demote(score: number, multiplier: number): number {
  return score >= 0 ? score * multiplier : score / multiplier;
}

/**
 * Blends the top `windowSize` entries of `ranked` with cross-encoder
 * `rawScores` (same order, `query`-relative), then re-sorts the WHOLE array
 * (not just the window) using `compareScoredResults`. Candidates outside the
 * window are left untouched (implicit neutral 1.0 multiplier).
 *
 * `rawScores.length` must equal `windowSize` EXACTLY (not <=, not >=) — any
 * mismatch throws, treated as a `Reranker` contract violation by the caller
 * (caught by search.ts's timeout/fallback wrapper), never silently
 * misaligning scores to the wrong candidates in either direction.
 */
export function applyRerankScores(ranked: ScoredResult[], windowSize: number, rawScores: number[]): ScoredResult[] {
  if (rawScores.length !== windowSize) {
    throw new Error(
      `applyRerankScores: rawScores.length (${rawScores.length}) !== windowSize (${windowSize}) — Reranker contract violation`,
    );
  }

  // A non-finite raw score (NaN/±Infinity) would otherwise flow silently
  // into `normalizeRawScore`'s `Math.max(sigmoid, MIN_MULTIPLIER)` as NaN
  // (`Math.max` with a NaN operand returns NaN, it does not clamp it) —
  // `demote()` then produces a NaN `score`, which `compareScoredResults`'s
  // sort comparator treats as neither less-than nor greater-than anything,
  // leaving that item's position in the final order unspecified and
  // silently breaking spec-search.md's deterministic total-order guarantee.
  // Treated as the same `Reranker` contract violation as a length mismatch
  // above — caught by search.ts's fallback wrapper — rather than a NaN
  // quietly reaching the sort (plan-audit finding, fixed 2026-08-13).
  const nonFiniteIndex = rawScores.findIndex((score) => !Number.isFinite(score));
  if (nonFiniteIndex !== -1) {
    throw new Error(
      `applyRerankScores: rawScores[${nonFiniteIndex}] (${rawScores[nonFiniteIndex]}) is not a finite number — Reranker contract violation`,
    );
  }

  const blended = ranked.map((result, index): ScoredResult => {
    if (index >= windowSize) {
      return result;
    }
    const multiplier = normalizeRawScore(rawScores[index] ?? 0);
    return { ...result, score: demote(result.score, multiplier) };
  });

  return blended.sort(compareScoredResults);
}
