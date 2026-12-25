// Abstention metrics for the insufficient-evidence signal (plan-rag-gaps-2026-12.md Phase 4a, R8), beside retrieval-metrics.ts
// and with the same conventions: pure, no I/O, an empty set scores 0 (never NaN). A query "abstains at a floor" when its top
// PRE-POLICY dense cosine is below the floor, or when it returned nothing (`undefined`). Two numbers per floor:
//   - answerableRecall: of the answerable queries, the share that do NOT abstain (higher is better);
//   - abstainRate: of the unanswerable queries, the share that DO abstain (higher is better).
// The floor trades one against the other; the recorded eval picks it, this file only measures it.

export interface AbstentionAtFloor {
  floor: number;
  answerableRecall: number;
  abstainRate: number;
}

function assertFiniteFloor(floor: number): void {
  if (!Number.isFinite(floor)) {
    throw new Error(`abstention floor (${floor}) must be a finite number`);
  }
}

/** A missing or non-finite top score counts as "no evidence", so it abstains at every floor. */
function abstains(topScore: number | undefined, floor: number): boolean {
  return topScore === undefined || !Number.isFinite(topScore) || topScore < floor;
}

/** Share of `scores` that abstain at `floor`; 0 for an empty set. */
function abstainShare(scores: readonly (number | undefined)[], floor: number): number {
  if (scores.length === 0) {
    return 0;
  }
  return scores.filter((score) => abstains(score, floor)).length / scores.length;
}

export function abstentionAtFloor(
  answerableTopScores: readonly (number | undefined)[],
  unanswerableTopScores: readonly (number | undefined)[],
  floor: number,
): AbstentionAtFloor {
  assertFiniteFloor(floor);
  return {
    floor,
    answerableRecall: answerableTopScores.length === 0 ? 0 : answerableTopScores.filter((score) => !abstains(score, floor)).length / answerableTopScores.length,
    abstainRate: abstainShare(unanswerableTopScores, floor),
  };
}

/** One row per floor, in the order given. */
export function abstentionSweep(
  answerableTopScores: readonly (number | undefined)[],
  unanswerableTopScores: readonly (number | undefined)[],
  floors: readonly number[],
): AbstentionAtFloor[] {
  return floors.map((floor) => abstentionAtFloor(answerableTopScores, unanswerableTopScores, floor));
}
