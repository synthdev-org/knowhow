// Shared "ScoredResult -> Citation" mapping (docs/plans/plan-complete-
// wiki.md Phase 3: "reusing that existing mapping helper rather than
// re-deriving it"), extracted from `get-page.ts`'s own original inline
// citation mapping so both `GetPage` (get-page.ts) and `Answer` (answer.ts)
// — the two wiki/app use cases that derive `Citation[]` from a
// `search/app` `ScoredResult[]` with `fact_context` already attached — stay
// byte-for-byte identical rather than silently drifting apart.
import type { Citation, ScoredResult } from "../domain/dtos.js";

export function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

/**
 * Field-by-field the same shape `GetPage`'s own citation mapping already
 * established: `quote` prefers `matchedExcerpt`, falling back to a
 * truncated `content`; `trustTier`/`epistemicStatus` come straight from
 * `factContext`; `url`/`sourceType` are not populated by anything in this
 * module today. `title` is caller-supplied — `GetPage` always passes `null`
 * (`PageContent.citations` has never surfaced a title); `Answer` passes the
 * model-resolved `AnswerCitation.title` instead, since search/app's answer
 * synthesis path already computed one (synthesize-answer.ts's own
 * `toAnswerSynthesisSource` precedence: summary, falling back to a
 * truncated content).
 */
export function citationFromScoredResult(result: ScoredResult, title: string | null): Citation {
  return {
    ref: { type: result.ref.type, id: result.ref.id },
    title,
    url: null,
    quote: result.matchedExcerpt ?? truncate(result.content, 240),
    sourceType: null,
    trustTier: result.factContext?.trustTier ?? null,
    epistemicStatus: result.factContext?.epistemicStatus ?? null,
    ...(result.unverified === true ? { unverified: true as const, ...(result.origin !== undefined ? { origin: result.origin } : {}) } : {}),
  };
}
