// Typed degradation vocabulary (spec-search.md "Degradation and failure
// handling"; docs/plans/plan-phase-4.md "E. Degradation"). This module
// declares the SHAPES only — the actual degradation BEHAVIOR (catching a
// failed port call and choosing which of these to throw/return, the
// mandatory HyDE→raw fallback, the one-immediate-retry rule, batching
// relatedEntitiesFor) is a parallel/later app-layer stage's job, per
// architecture rule 12 ("port calls must be handled like remote calls").
//
// Every port call `search/app` makes is idempotent (these are all reads);
// nothing here mutates anything, so retrying is always safe.
import type { ResolvedEntity } from "@knowhow/indexing";

// Thrown when `Search` has no vector to search with — `Embedder.embed`
// failed, or `IndexQuery.searchCandidates`/`getDetail`/etc. failed or timed
// out. Distinct from `IndexQueryUnavailable` below so a caller can tell "the
// vector-search path itself is down" (this) from "a specific IndexQuery call
// this method depends on failed" (that) even though both currently mean
// "typed error, not a crash, not a silent empty result" per the degradation
// table's normative behavior.
export class SearchUnavailable extends Error {
  constructor(
    reason: string,
    readonly cause?: unknown,
  ) {
    super(`search unavailable: ${reason}`);
    this.name = "SearchUnavailable";
  }
}

// Propagated typed error for `IndexQuery.*` failures/timeouts on `GetRef`/
// `GetRelated` — spec-search.md's degradation table: "Typed SearchUnavailable
// (Search) / propagated typed error (others)". A distinct name (rather than
// reusing SearchUnavailable for every call site) so a GetRef/GetRelated
// caller isn't forced to read "unavailable for SEARCH" framing when its own
// call, not the Search pipeline, is what failed.
export class IndexQueryUnavailable extends Error {
  constructor(
    reason: string,
    readonly cause?: unknown,
  ) {
    super(`index query unavailable: ${reason}`);
    this.name = "IndexQueryUnavailable";
  }
}

// A structured "not found" RESULT — never thrown. This is a normal return
// branch of the Query port's union return types (spec-search.md:
// `GetRef(...) -> ... | NotFound`; `GetRelated(...) -> ... | ... | NotFound`),
// covering both "ref absent or fails a hard filter" (GetRef) and
// "resolveEntity resolved to zero entities" (GetRelated) — and, per the
// degradation table, "a layer's artifacts don't exist yet" degrades to this,
// never to an error.
export interface NotFound {
  readonly kind: "NotFound";
}

export const NOT_FOUND: NotFound = { kind: "NotFound" };

// GetRelated's ambiguous bare-name resolution (spec-mcp-server.md
// "AMBIGUOUS_REFERENCE"; spec-search.md "Query port": `resolveEntity`
// results ">1 (and no disambiguating type) → AmbiguousReference{candidates}"`).
// A value, not a thrown error, carrying the candidates for the caller to
// disambiguate.
export interface AmbiguousReference {
  readonly kind: "AmbiguousReference";
  readonly candidates: ResolvedEntity[];
}

export function ambiguousReference(candidates: ResolvedEntity[]): AmbiguousReference {
  return { kind: "AmbiguousReference", candidates };
}
