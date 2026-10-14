// Max-member-sensitivity computation for RAPTOR summaries (spec-indexing.md
// "Retrieval interplay": "the RAPTOR ... build steps record the MOST
// RESTRICTIVE sensitivity among their member chunks"). Pure domain logic — a
// summary aggregates many facts and deliberately carries no fact_context row
// of its own (no scope/temporal/epistemic signal is meaningful over a mixed
// cluster), but sensitivity is the one hard-filter-relevant signal it MUST
// still carry, so it cannot become a sensitivity bypass once summaries are
// surfaced as candidates (plan-phase-5.md "No search-surface change beyond
// candidates").
//
// Reuses the SAME restrictiveness ordering as
// domain/index-query-filters.ts's `sensitivityRank` (not re-derived) — both
// files agree on "higher rank = more restrictive" by construction, never two
// independently hand-maintained orderings.

import type { Sensitivity } from "./dtos.js";
import { sensitivityRank } from "./index-query-filters.js";

/** The value a MISSING signal resolves to — deliberately the most restrictive
 * tier, so an absent sensitivity can never become a bypass. Single source for
 * pg-raptor-store.ts, community-sensitivity.ts and pg-index-query.ts's
 * aggregate fetch (plan-workstream-4.md A4). Interpolated into SQL, so it
 * must stay a string-literal `as const` (unit-asserted to be a real tier). */
export const FALLBACK_SENSITIVITY = "confidential" as const satisfies Sensitivity;

/** Thrown when asked for the max sensitivity of an empty member set — a
 * cluster with zero members should never reach this function (BuildRaptorTree
 * only calls it once a cluster has at least one member); a silent fallback
 * (e.g. defaulting to 'public') would risk under-restricting a summary whose
 * membership computation had a bug upstream. */
export class EmptySensitivitySetError extends Error {
  constructor() {
    super("indexing/: maxSensitivity requires at least one member sensitivity");
    this.name = "EmptySensitivitySetError";
  }
}

/** The most restrictive (highest-rank) sensitivity among `sensitivities` —
 * e.g. one 'confidential' chunk among mostly 'public' ones yields
 * 'confidential' for the whole cluster. */
export function maxSensitivity(sensitivities: readonly Sensitivity[]): Sensitivity {
  if (sensitivities.length === 0) {
    throw new EmptySensitivitySetError();
  }
  return sensitivities.reduce((mostRestrictive, current) =>
    sensitivityRank(current) > sensitivityRank(mostRestrictive) ? current : mostRestrictive,
  );
}
