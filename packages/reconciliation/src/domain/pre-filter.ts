// Deterministic pre-filter scorer (spec-reconciliation.md decision 2,
// "DECIDED (fixed by spec-fact-context.md axis 5)": "a deterministic scorer
// — no LLM call — ranks [candidates] by age since asserted_at with no
// explicit effective_until, low trust_tier, high fan-in ... and any prior
// unresolved-conflict flag from an earlier run. Only candidates above a
// configurable threshold proceed to the LLM judgment.").
//
// Pure, DB-free (architecture rule 2 — domain code never touches
// infrastructure): every signal this function needs is passed in by the
// caller (reconciliation/app), which is the layer that actually has a
// database connection to check "does this pair already have an active
// unresolved fact_conflicts row" against. This function only combines
// already-known signals into one number.

/** Candidate-generation signals — the shape
 * `ReconciliationSource.findConflictCandidates` returns per candidate. */
export interface PreFilterCandidateSignals {
  /** Cosine (or equivalent) similarity to the seed fact, 0..1. */
  similarity: number;
  /** Entity/link fan-in count to the same subject (GraphRAG Layer 4),
   * always >= 0. */
  fanIn: number;
}

/** The subset of a fact's `FactContext` the pre-filter actually reads —
 * deliberately narrower than the full `FactContext` shape so this module
 * doesn't need to import indexing/'s DTOs just to score three fields. */
export interface PreFilterFactSignals {
  /** ISO-8601 timestamp the fact was asserted. */
  assertedAt: string;
  /** `null` means "still in effect" — a fact with no explicit expiry that
   * is also old is exactly the "might be stale but nobody said so" case
   * decision 2 wants weighted up. */
  effectiveUntil: string | null;
  trustTier: 1 | 2 | 3;
}

/** Weights sum to 1.0 so the combined score stays in [0, 1] as long as each
 * per-signal component below is itself normalized to [0, 1]. Similarity
 * carries the most weight — it's the strongest signal that two facts are
 * even about the same subject at all, which every other signal presupposes.
 * The remaining weight is split across the three staleness/authority/prior-
 * flag signals decision 2 names, roughly evenly, with a slight bias toward
 * age (the single strongest "this might be outdated" signal on its own)
 * over trust tier and fan-in. These weights are a starting judgment call,
 * not independently validated against real corpus data — same
 * "assumption pending validation" status as this spec's other unsized
 * defaults (RECONCILIATION_MAX_JUDGMENTS_PER_RUN, the alerting thresholds).
 */
const WEIGHT_SIMILARITY = 0.4;
const WEIGHT_AGE = 0.2;
const WEIGHT_TRUST_TIER = 0.15;
const WEIGHT_FAN_IN = 0.15;
const WEIGHT_PRIOR_FLAG = 0.1;

/** Age (in days) at which the age component saturates to 1.0 — a fact
 * asserted a year or more ago with no `effectiveUntil` is treated as
 * "maximally stale-looking" for pre-filter purposes; older still doesn't
 * score any higher. */
const AGE_SATURATION_DAYS = 365;

/** Fan-in count at which the fan-in component saturates to 1.0 — chosen so
 * a handful of references (a fact that's clearly a hub for its subject)
 * already scores near the top, without a runaway hub dominating every
 * other signal. */
const FAN_IN_SATURATION_COUNT = 10;

function clamp01(value: number): number {
  if (Number.isNaN(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

/** Age component: 0 when the fact has an explicit `effectiveUntil` (its
 * validity window is already stated, so "age" isn't the risk signal
 * decision 2 is after) or when it was asserted in the future/just now;
 * otherwise scales linearly up to `AGE_SATURATION_DAYS`. */
function ageComponent(fact: PreFilterFactSignals, now: Date): number {
  if (fact.effectiveUntil !== null) {
    return 0;
  }
  const assertedAtMs = Date.parse(fact.assertedAt);
  if (Number.isNaN(assertedAtMs)) {
    return 0;
  }
  const ageDays = (now.getTime() - assertedAtMs) / (1000 * 60 * 60 * 24);
  if (ageDays <= 0) {
    return 0;
  }
  return clamp01(ageDays / AGE_SATURATION_DAYS);
}

/** Trust-tier component: tier 1 (most trusted) contributes 0, tier 3 (least
 * trusted) contributes 1 — "low trust_tier" (decision 2) scores HIGHER,
 * since a low-trust fact is more likely to be the stale/wrong one in a
 * disagreeing pair. */
function trustTierComponent(fact: PreFilterFactSignals): number {
  return clamp01((fact.trustTier - 1) / 2);
}

function fanInComponent(candidate: PreFilterCandidateSignals): number {
  return clamp01(candidate.fanIn / FAN_IN_SATURATION_COUNT);
}

/**
 * Scores one candidate pair for whether it's worth an expensive
 * `ConflictJudge` LLM call. Higher = more worth judging. Deterministic and
 * pure — same inputs always produce the same output, no I/O.
 *
 * @param candidate similarity/fanIn signals for this specific candidate
 *   (from `ReconciliationSource.findConflictCandidates`).
 * @param fact the CANDIDATE fact's own context signals (age/trust) — the
 *   caller decides whether to score the seed fact, the candidate fact, or
 *   both and combine; this function scores exactly one fact's signals per
 *   call, matching one candidate row.
 * @param hasPriorUnresolvedConflictFlag whether this pair (or either fact
 *   in it) already has an active `unresolved` `fact_conflicts` row from an
 *   earlier sweep — checking the DB for this is the caller's job
 *   (reconciliation/app), never this pure function's.
 * @param now injectable for deterministic tests; defaults to the real
 *   current time in production.
 */
export function scorePreFilterCandidate(
  candidate: PreFilterCandidateSignals,
  fact: PreFilterFactSignals,
  hasPriorUnresolvedConflictFlag: boolean,
  now: Date = new Date(),
): number {
  const similarityComponent = clamp01(candidate.similarity);
  const age = ageComponent(fact, now);
  const trust = trustTierComponent(fact);
  const fanIn = fanInComponent(candidate);
  const priorFlag = hasPriorUnresolvedConflictFlag ? 1 : 0;

  const score =
    WEIGHT_SIMILARITY * similarityComponent +
    WEIGHT_AGE * age +
    WEIGHT_TRUST_TIER * trust +
    WEIGHT_FAN_IN * fanIn +
    WEIGHT_PRIOR_FLAG * priorFlag;

  // Defensive clamp: every weighted component above is already in [0, 1]
  // and the weights sum to 1.0, so this is a no-op in practice — kept as a
  // guard against a future weight-tuning change accidentally breaking the
  // [0, 1] invariant callers (and meetsPreFilterThreshold's callers) rely on.
  return clamp01(score);
}

/**
 * Decision 2's "only candidates above a configurable threshold proceed to
 * the LLM judgment" gate. Split out from the scorer itself so
 * `RECONCILIATION_PRE_FILTER_THRESHOLD` (composition-root config) can be
 * compared without every caller re-deriving the `>=` comparison.
 * Inclusive at the boundary: a candidate scoring exactly `threshold`
 * proceeds.
 */
export function meetsPreFilterThreshold(score: number, threshold: number): boolean {
  return score >= threshold;
}
