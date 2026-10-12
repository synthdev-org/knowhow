// Retrieval evaluation metrics — the single shared definition of
// precision@k, recall@k, MRR (reciprocalRank), and NDCG@k for this repo's
// retrieval before/after signal (docs/plans/plan-workstream-2.md Phase 2 —
// "Metric functions + harness upgrade"; consumed by the golden-set harness,
// tools/golden-set-search-eval.ts, which DELETED its local
// precisionAt10/reciprocalRank copies in favor of these imports). Per that
// plan's Assumptions, workstreams 3–7 each import the identical definitions
// from here for their own before/after comparisons — two copies of "what
// recall@10 means" is how a before/after signal silently rots. Pure domain
// logic over (ranked labels, relevance judgments) — no I/O, no port calls,
// same posture as ranking-policy.ts — unit-tested in
// retrieval-metrics.test.ts.
//
// Exactness constraints this module exists to preserve (plan Phase 2):
//   - precisionAtK divides by the FIXED k, never by ranked.length — a short
//     result page must read as low precision, not dilute the denominator.
//     This is verbatim the replaced local implementation
//     (tools/golden-set-search-eval.ts precisionAt10, lines 288-292).
//   - reciprocalRank is verbatim the replaced local implementation
//     (tools/golden-set-search-eval.ts lines 294-297): 1 over the 1-based
//     position of the first judged-relevant label, 0 when none appears.
//
// Grading: ndcgAtK is graded-capable via an optional per-doc grade map —
// every judged doc's gain defaults to binary 1, and an explicit map entry
// overrides that doc's gain (an explicit 0 marks a judged-but-not-relevant
// doc; gains must be finite non-negative numbers, validated — a NaN gain
// would silently poison the NDCG a CI gate later compares against, and a
// negative gain would inflate the ideal DCG). precisionAtK / recallAtK /
// reciprocalRank stay binary over the judged set: their standard definitions
// consume only judged-set membership, so a grade map would be dead input
// there. The ideal DCG is computed over the FULL judged set (a perfect
// ranker places every judged doc at the top, largest gain first), never over
// the retrieved prefix only — otherwise NDCG would read a perfect 1.0 for a
// ranker that surfaces only some of the relevant docs.
//
// Conventions chosen where the literature offers several, recorded so every
// consumer shares them: DCG uses the linear-gain variant,
// gain_i / log2(position_i + 1) with 1-based positions; an empty judged set
// scores 0 (never NaN, and no free credit) for every metric — a query with
// no relevant docs contributes nothing to an aggregate mean rather than
// inflating it.

/** k must be a positive integer — it is the "at k" in every metric name. A
 * zero, negative, or fractional k is a caller bug (a slice(0, k) with k <= 0
 * is always empty and a division by it is always degenerate), never a
 * meaningful evaluation window; thrown rather than silently zeroed/NaN'd so
 * a misconfigured eval run fails loudly instead of reporting a fabricated
 * number. */
function assertPositiveIntegerK(functionName: string, k: number): void {
  if (!Number.isInteger(k) || k <= 0) {
    throw new Error(`${functionName}: k (${k}) must be a positive integer`);
  }
}

/** Fraction of the top-k ranked labels that are judged relevant, over the
 * FIXED k — the replaced harness local (tools/golden-set-search-eval.ts
 * lines 288-292), moved here verbatim so the harness's historical
 * precision@10 semantics survive the move unchanged. */
export function precisionAtK(ranked: readonly string[], relevant: ReadonlySet<string>, k: number): number {
  assertPositiveIntegerK("precisionAtK", k);
  const topK = ranked.slice(0, k);
  const hits = topK.filter((label) => relevant.has(label)).length;
  return hits / k;
}

/** Fraction of the judged-relevant set retrieved within the top k. 0 when
 * the judged set is empty (0/0 is meaningless; a query with no relevant docs
 * earns no recall credit in an aggregate mean). */
export function recallAtK(ranked: readonly string[], relevant: ReadonlySet<string>, k: number): number {
  assertPositiveIntegerK("recallAtK", k);
  if (relevant.size === 0) {
    return 0;
  }
  const topK = ranked.slice(0, k);
  const hits = topK.filter((label) => relevant.has(label)).length;
  return hits / relevant.size;
}

/** 1 over the 1-based position of the first judged-relevant label (the MRR
 * per-query term), 0 when none appears — the replaced harness local
 * (tools/golden-set-search-eval.ts lines 294-297), moved here verbatim.
 * Later relevant labels never change the value: only the first hit counts. */
export function reciprocalRank(ranked: readonly string[], relevant: ReadonlySet<string>): number {
  const index = ranked.findIndex((label) => relevant.has(label));
  return index === -1 ? 0 : 1 / (index + 1);
}

/** The graded gain of one label under (judged set, optional grade map): 0
 * for a label outside the judged set; the explicit grade for a judged label
 * with a map entry (validated finite non-negative — see this file's header);
 * the binary default 1 for a judged label with no entry. Shared by the DCG
 * and ideal-DCG sums in ndcgAtK so the two can never disagree about what a
 * doc is worth. */
function gainOf(relevant: ReadonlySet<string>, grades: ReadonlyMap<string, number> | undefined, label: string): number {
  if (!relevant.has(label)) {
    return 0;
  }
  const grade = grades?.get(label);
  if (grade === undefined) {
    return 1;
  }
  if (!Number.isFinite(grade) || grade < 0) {
    throw new Error(`ndcgAtK: grade for judged doc "${label}" (${grade}) must be a finite non-negative number`);
  }
  return grade;
}

/** NDCG@k: the DCG of `ranked`'s top k over the ideal DCG of the FULL judged
 * set (every judged doc's gain, sorted largest-first, discounted by the same
 * per-position log2 and cut at k). Linear gains — a judged doc is worth its
 * explicit grade, or the binary default 1 when the optional grade map has no
 * entry for it. 0 when the judged set is empty or every judged gain is 0
 * (nothing to normalize against — never NaN). */
export function ndcgAtK(
  ranked: readonly string[],
  relevant: ReadonlySet<string>,
  k: number,
  grades?: ReadonlyMap<string, number>,
): number {
  assertPositiveIntegerK("ndcgAtK", k);
  let dcg = 0;
  const window = Math.min(k, ranked.length);
  for (let i = 0; i < window; i++) {
    dcg += gainOf(relevant, grades, ranked[i]!) / Math.log2(i + 2);
  }
  const idealGains = [...relevant]
    .map((label) => gainOf(relevant, grades, label))
    .sort((a, b) => b - a)
    .slice(0, k);
  let idcg = 0;
  for (let i = 0; i < idealGains.length; i++) {
    idcg += idealGains[i]! / Math.log2(i + 2);
  }
  return idcg === 0 ? 0 : dcg / idcg;
}
