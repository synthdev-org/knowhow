// Max-member-sensitivity computation for Layer 4 communities
// (plan-phase-5.md "Layer 4 — GraphRAG" / "The community-detection batch
// job": "compute and record max-member sensitivity across the community's
// constituent entities' most-sensitive associated link/fact_context").
//
// JUDGMENT CALL (documented here and in this stage's report): spec-indexing.md's
// "Retrieval interplay" section states the rule generically as "the most
// restrictive sensitivity among their MEMBER CHUNKS" for both RAPTOR
// summaries and communities — literally true for RAPTOR (a summary's
// members ARE chunks, domain/raptor-sensitivity.ts), but a community's
// members are ENTITIES, which carry no sensitivity of their own
// (spec-fact-context.md "Where context attaches": "Entities themselves do
// not get context rows — the claims about it live on its links and
// propositions"). This stage's own brief resolves the gap explicitly:
// derive a community's sensitivity from its constituent entities' most
// restrictive ASSOCIATED LINK's `fact_context.sensitivity` (a link IS a
// claim and does get a fact_context row — spec-fact-context.md amendment 2)
// — the same "most restrictive wins, never a bypass" invariant, just applied
// to the artifact type (links) that actually carries a sensitivity signal
// for this layer, instead of the literal wording's "chunks".
//
// Pure, domain-owned (rule 2), exercised directly (rule-testing rule 4) —
// reuses the SAME restrictiveness ordering as raptor-sensitivity.ts's
// `maxSensitivity` (not re-derived; both agree on "higher rank = more
// restrictive" by construction).

import type { Sensitivity } from "./dtos.js";
import { maxSensitivity } from "./raptor-sensitivity.js";

/** A community whose constituent entities touch NO `links` row at all (e.g.
 * a singleton community with no recorded relationship) has no sensitivity
 * signal to derive from. Falls back to the MOST restrictive value —
 * mirrors `pg-raptor-store.ts`'s own `FALLBACK_SENSITIVITY` convention for
 * the identical "missing signal must never become a bypass" reasoning —
 * rather than defaulting to 'public', which would risk under-restricting a
 * community whose real membership sensitivity is simply unrecorded. */
const FALLBACK_SENSITIVITY: Sensitivity = "confidential";

/**
 * The most restrictive sensitivity among `linkSensitivities` — the
 * `fact_context.sensitivity` values of every `links` row touching any of a
 * community's member entities (`CommunityStore.loadLinkSensitivities`).
 * Falls back to `FALLBACK_SENSITIVITY` when empty (see above) rather than
 * throwing, unlike `maxSensitivity` itself — a community with zero
 * associated links is an expected, valid state (not a caller bug the way an
 * empty RAPTOR cluster would be), so this function stays total.
 */
export function communityMaxSensitivity(linkSensitivities: readonly Sensitivity[]): Sensitivity {
  if (linkSensitivities.length === 0) {
    return FALLBACK_SENSITIVITY;
  }
  return maxSensitivity(linkSensitivities);
}
