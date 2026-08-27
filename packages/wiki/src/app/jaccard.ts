// Entity-overlap (Jaccard) matching — spec-wiki.md "Stable identifiers":
// "reconcile each new cluster against the current wiki.page set by
// entity-set overlap — Jaccard similarity of member entities/chunks... NEVER
// by raw summaries.id/community_id" (FR3). Pure domain logic (no I/O, no
// port calls) — a `wiki/app`-owned helper rather than a `wiki/domain` one
// only because `wiki/domain` is this phase's already-frozen, PARALLEL
// sibling-stage territory (see this stage's report); it has no dependency on
// any port or DTO this stage didn't already receive frozen, so it is
// reusable verbatim wherever it's needed.
//
// JUDGMENT CALL: `CandidateGrouping.memberEntityIds` is deliberately
// polymorphic by grouping origin (spec-wiki.md "Data model": "each candidate
// grouping's member-entity-id set" — GraphRAG-community-backed groupings
// carry ENTITY ids, RAPTOR-summary-backed groupings carry CHUNK ids;
// `wiki.page.kind` doesn't structurally distinguish which backs a given
// `cluster` page). Jaccard similarity is computed over whatever id set is
// given — it never needs to know which kind of id it's comparing, only that
// both sides come from the same universe (both entity ids, or both chunk
// ids) for the comparison to be meaningful. This module doesn't police
// that; it's the caller's job to only ever compare like-with-like sets (see
// reconcile-structure.ts).

/** Jaccard similarity of two id sets: |A ∩ B| / |A ∪ B|. Two empty sets are
 * defined as similarity 0 (not 1/NaN) — an empty grouping can never "match"
 * anything, including another empty grouping, since there is nothing to
 * overlap on. */
export function jaccardSimilarity(a: readonly string[], b: readonly string[]): number {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }
  let intersectionSize = 0;
  for (const id of setA) {
    if (setB.has(id)) {
      intersectionSize++;
    }
  }
  const unionSize = setA.size + setB.size - intersectionSize;
  return intersectionSize / unionSize;
}

/** True iff `a` and `b` are "the same grouping" per the Jaccard-overlap
 * mechanism (spec-wiki.md "Stable identifiers") — similarity at or above
 * `jaccardMin`. */
export function isSameGrouping(a: readonly string[], b: readonly string[], jaccardMin: number): boolean {
  return jaccardSimilarity(a, b) >= jaccardMin;
}

/** Given a candidate id set and a list of `{ id, memberIds }` haystack
 * entries, returns the BEST Jaccard match at or above `jaccardMin` (or
 * `undefined` if none clears the bar) — a simple greedy "closest match"
 * strategy, not a global optimal assignment (out of scope for v1; see this
 * stage's report). Ties broken by first-encountered (stable, deterministic
 * given a stable input order). */
export function bestJaccardMatch<T extends { id: string; memberIds: readonly string[] }>(
  candidateMemberIds: readonly string[],
  haystack: readonly T[],
  jaccardMin: number,
): T | undefined {
  let best: T | undefined;
  let bestScore = jaccardMin;
  for (const entry of haystack) {
    const score = jaccardSimilarity(candidateMemberIds, entry.memberIds);
    // The `best === undefined` half covers the first candidate to clear the
    // bar even if it only ties the bar itself (bestScore initialized to
    // jaccardMin, so a score exactly equal to jaccardMin only wins if
    // nothing has won yet).
    if (score >= jaccardMin && (score > bestScore || best === undefined)) {
      best = entry;
      bestScore = score;
    }
  }
  return best;
}
