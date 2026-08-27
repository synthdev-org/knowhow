// Query-context inference merge — Decision D3, Assumption A8
// (docs/plans/plan-context-intelligence.md WP5; spec-search.md "Query
// planning"; spec-fact-context.md "Retrieval requirements"). Pure domain
// logic (no I/O), implementing A8's four rules TOGETHER as one function:
//
//   1. Past-only — an inferred `historical` marker resolves ONLY to the
//      internal `includePastExpired` widening, never to the caller-facing
//      `includeExpired`. This function only ever resolves that ONE boolean
//      gate; the "never a not-yet-effective fact" bound itself is enforced
//      downstream by `isWithinTemporalWindow`/its SQL twin
//      (`packages/indexing/src/domain/index-query-filters.ts`), not here.
//   2. Caller-omitted-only — any explicit caller `includeExpired` (`true`
//      OR `false`) disables the widening for this request; only `undefined`
//      (the caller-omitted tri-state, `query-context.ts`) allows it.
//   3. Cursor-less requests only — NOT this function's concern; it is only
//      ever called from `search/app/search.ts`'s page-1 (cursor-less)
//      branch, after a fresh planning-stage LLM call. Continuation pages
//      never call this function at all — they read the cursor-carried
//      value back instead (`cursor.ts`'s `decodeCursorForContext` for
//      `includePastExpired`, `decodeCursor`'s `components` field for the
//      resolved components signal below).
//   4. Cursor-carried — also not this function's concern (see rule 3); both
//      `includePastExpired` and `components` this function resolves are
//      what search/app records into the cursor at mint time, so a page-2+
//      request re-ranks with the SAME resolved values page 1 used instead
//      of silently falling back to the caller's own (possibly narrower)
//      `components`.
//
// "Every tri-state resolves to a definite boolean before
// toHardFilterContext/computeFilterHash runs" (A8.2's postcondition) is
// exactly what this function's return type guarantees — every field here is
// a plain, definite value, never itself tri-state.
import type { InferredQueryContext } from "@knowhow/enrichment";

export type { InferredQueryContext };

export interface QueryContextInferenceInput {
  /** Caller-supplied `include_expired`, exactly as threaded onto
   * `QueryContext.includeExpired` — `undefined` means the caller omitted it
   * entirely (mcp-server/'s A8.2 tri-state), distinct from an explicit
   * `false`. */
  includeExpired: boolean | undefined;
  /** Caller-supplied `components`. Empty/absent are both read as "the
   * caller supplied none" — the same convention `RankingPolicy`'s
   * `componentsWeight` already applies to this exact field (either side
   * empty is neutral). */
  components: string[] | undefined;
  /** The planning-stage LLM call's inferred output, if any — absent when
   * inference wasn't requested (flag off / raw path), or was requested and
   * attempted but failed/timed out/returned nothing parseable. */
  inferredContext: InferredQueryContext | undefined;
}

export interface QueryContextInferenceResult {
  /** Resolved, definite boolean — safe to feed straight into
   * `toHardFilterContext`/`computeFilterHash`/`IndexQuery.searchCandidates`.
   * Inference never changes this value (only `includePastExpired` below) —
   * it is always just `input.includeExpired ?? false`. */
  includeExpired: boolean;
  /** A8.1's past-only internal widening — resolved, definite boolean. */
  includePastExpired: boolean;
  /** Resolved components signal for `RankingContext.callerComponents` — the
   * caller's own value when supplied, else the inferred one, else
   * `undefined` (neutral). */
  components: string[] | undefined;
  /** True iff `components` above actually came from inference rather than
   * the caller — observability only (never read by ranking). */
  componentsInferred: boolean;
}

export function mergeInferredQueryContext(input: QueryContextInferenceInput): QueryContextInferenceResult {
  const includeExpired = input.includeExpired ?? false;

  // Rule 2 (caller-omitted-only): only an OMITTED (undefined) caller value
  // allows the inferred `historical` marker to resolve into a widening —
  // an explicit `true` or `false` disables it for this request, regardless
  // of what the model inferred.
  const callerOmittedIncludeExpired = input.includeExpired === undefined;
  const includePastExpired = callerOmittedIncludeExpired && input.inferredContext?.historical === true;

  // "Caller supplied none" reads both an absent array and an empty one as
  // "no signal" — RankingPolicy.componentsWeight already treats an empty
  // caller array as neutral (same as absent), so falling back to inference
  // in either case is consistent, not a new special case.
  const callerSuppliedComponents = input.components !== undefined && input.components.length > 0;
  const inferredComponents = input.inferredContext?.components;
  const useInferredComponents =
    !callerSuppliedComponents && inferredComponents !== undefined && inferredComponents.length > 0;

  return {
    includeExpired,
    includePastExpired,
    components: useInferredComponents ? inferredComponents : input.components,
    componentsInferred: useInferredComponents,
  };
}
