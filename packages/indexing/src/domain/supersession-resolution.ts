// In-text supersession resolution (Layer 2; spec-fact-context.md axis 2 —
// "Population is phased: at extraction time, only in-text explicit
// supersession is emitted... resolved to a target fact by a lookup step";
// spec-indexing.md "Population at enrichment (Layers 2/4)": "`supersedesRef`
// values are resolved to existing fact ids in a separate lookup step and
// written to `fact_supersessions`").
//
// JUDGMENT CALL (see this stage's final report): neither spec fixes a
// MATCHING STRATEGY for resolving the free-text `supersedesRef` phrase (e.g.
// "the December 2025 policy") to an existing `fact_context` row — only that
// resolution happens as "a separate lookup step" and that a non-match must
// skip, never invent a dangling FK or fail the whole ingest. This module
// picks the simplest deterministic strategy that needs no new
// infrastructure (no full-text index, no second LLM call): a case-insensitive
// substring match of the reference phrase against candidate propositions'
// own content. Kept pure and DB-free (rule-testing rule 1/4) — the Postgres
// adapter fetches candidate (factContextId, content) pairs for the tenant's
// existing propositions and this function does the matching.

export interface SupersessionCandidate {
  factContextId: string;
  content: string;
}

/**
 * Resolves `supersedesRef` to the `factContextId` of the first candidate
 * whose `content` contains it (case-insensitive substring match), or `null`
 * if none match. Never guesses: a `supersedesRef` that matches nothing
 * resolves to `null`, and the caller must skip/log that supersession rather
 * than write a dangling reference (spec-indexing.md's "if no match is found,
 * do not fail the whole ingest — log/skip that supersession").
 *
 * Callers should pass `candidates` ordered most-recent-first so that, when
 * more than one candidate matches, the FIRST (found) is "the most recently
 * asserted matching fact" — this function has no notion of recency itself.
 */
export function resolveSupersessionTarget(
  supersedesRef: string,
  candidates: readonly SupersessionCandidate[],
): string | null {
  const needle = supersedesRef.trim().toLowerCase();
  if (needle === "") {
    return null;
  }

  const match = candidates.find((candidate) => candidate.content.toLowerCase().includes(needle));
  return match?.factContextId ?? null;
}
