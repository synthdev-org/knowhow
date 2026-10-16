// plan-workstream-6.md D4 — multi-query max-score fusion. Pure, no I/O.
// Unions N arms' candidates by ref keeping the highest `baseScore` (a cosine
// on the scale RankingPolicy/the cursor/the rerank blend assume), then keeps
// the top `overfetchLimit` by baseScore desc / ref asc so the pool never
// exceeds the single-arm bound and is independent of arm order.
import type { CandidateHit } from "@knowhow/indexing";

import { refKey } from "./ranking-policy.js";

export interface FusionResult {
  candidates: CandidateHit[];
  /** Rows each arm won in the returned pool; sums to `candidates.length`. */
  armWins: number[];
  /** Winning arm index per returned candidate, parallel to `candidates`. */
  winningArms: number[];
}

export function fuseCandidateArms(arms: readonly (readonly CandidateHit[])[], overfetchLimit: number): FusionResult {
  const best = new Map<string, { hit: CandidateHit; arm: number }>();
  arms.forEach((arm, armIndex) => {
    for (const hit of arm) {
      const key = refKey(hit.ref);
      const current = best.get(key);
      // Equal scores: the lower arm index wins, so ties are order-stable per arm list.
      if (current === undefined || hit.baseScore > current.hit.baseScore) {
        best.set(key, { hit, arm: armIndex });
      }
    }
  });
  const sorted = [...best.entries()]
    .sort(([ka, a], [kb, b]) => (b.hit.baseScore !== a.hit.baseScore ? b.hit.baseScore - a.hit.baseScore : ka < kb ? -1 : ka > kb ? 1 : 0))
    .slice(0, overfetchLimit)
    .map(([, entry]) => entry);
  const armWins = new Array<number>(arms.length).fill(0);
  for (const entry of sorted) {
    armWins[entry.arm] = (armWins[entry.arm] ?? 0) + 1;
  }
  return { candidates: sorted.map((e) => e.hit), armWins, winningArms: sorted.map((e) => e.arm) };
}
