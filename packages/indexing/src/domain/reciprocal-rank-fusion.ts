// Pure reciprocal-rank-fusion logic for the hybrid (dense + lexical) arm of
// `PgIndexQuery.searchCandidates` (docs/plans/plan-workstream-3.md Phase 4;
// assumptions A1-A3, A5). Sibling of `baseScoreFromCosineDistance` in
// index-query-filters.ts: that function is how a DENSE `baseScore` is made,
// this one is how a FUSED `baseScore` is made. Kept DB-free and
// infrastructure-free (architecture rule 2) so every branch is unit-testable
// without Postgres (rule-testing rule 1); the Phase 5 adapter only supplies
// the two SQL-backed arm thunks `gatherHybridCandidates` runs.
//
// Only monotonicity of the fused score is contractual (spec-search.md
// decision 15) — higher = more relevant. It is NOT a cosine similarity.

import type { EmbeddableSourceType } from "./dtos.js";

/** RRF's rank-damping constant — A2: literature default, deliberately a code
 * constant rather than an env knob (no corpus evidence exists to turn it). */
export const RRF_K = 60;

/** Upper bound on query text handed to the lexical arm (A5). Longer text is
 * not truncated — a truncated tsquery silently changes meaning — the arm is
 * simply skipped and dense-only results are returned. */
export const MAX_LEXICAL_QUERY_CHARS = 1000;

/** Minimum shape an arm's row must carry to be fused. Generic callers attach
 * whatever else they need (content, fact context, ...) — fusion never reads it. */
export interface RankedRef {
  ref: { type: EmbeddableSourceType; id: string };
}

export interface FusedRef<T extends RankedRef = RankedRef> {
  /** The row from the FIRST list (in `lists` order) that carried this ref. */
  item: T;
  /** Normalized RRF score in (0, 1]; see `fuseRankedLists`. */
  score: number;
}

function refKey(ref: RankedRef["ref"]): string {
  return `${ref.type}\u0000${ref.id}`;
}

/**
 * Reciprocal-rank fusion (A2/A3). Each list is already ordered best-first;
 * a ref's rank in a list is its 1-based position there. A ref's raw score is
 * `Σ 1/(k + rank)` over the lists containing it (absent from a list = no
 * contribution; a ref repeated inside one list counts once, at its best
 * position). The raw score is divided by `armCount/(k+1)` — the best any
 * single ref could score (rank 1 in every arm) — giving a value in (0, 1]
 * that stays comparable in magnitude to the old cosine score. `armCount` is
 * the number of NON-EMPTY lists, so a lexical arm that found nothing leaves
 * the dense scores exactly as dense-only fusion would. Normalization is one
 * constant factor per call, so it never reorders anything.
 *
 * Total order: fused score desc, then `(type, id)` asc — deterministic,
 * same discipline as `RankingPolicy`'s tiebreak.
 */
export function fuseRankedLists<T extends RankedRef>(lists: readonly (readonly T[])[], k: number = RRF_K): FusedRef<T>[] {
  if (!Number.isFinite(k) || k < 0) {
    throw new RangeError(`RRF k must be a finite number >= 0, got ${k}`);
  }

  const nonEmpty = lists.filter((list) => list.length > 0);
  const armCount = nonEmpty.length;
  if (armCount === 0) {
    return [];
  }

  const raw = new Map<string, { item: T; sum: number }>();
  for (const list of nonEmpty) {
    const seen = new Set<string>();
    list.forEach((item, index) => {
      const key = refKey(item.ref);
      if (seen.has(key)) {
        return; // duplicate inside one list: best (first) position only
      }
      seen.add(key);
      const contribution = 1 / (k + index + 1);
      const existing = raw.get(key);
      if (existing) {
        existing.sum += contribution;
      } else {
        raw.set(key, { item, sum: contribution });
      }
    });
  }

  const best = armCount / (k + 1);
  return [...raw.values()]
    .map(({ item, sum }) => ({ item, score: sum / best }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.item.ref.type.localeCompare(b.item.ref.type) ||
        (a.item.ref.id < b.item.ref.id ? -1 : a.item.ref.id > b.item.ref.id ? 1 : 0),
    );
}

/**
 * Query-text guard for the lexical arm (A5): returns the trimmed text, or
 * `null` when the arm must be skipped (empty/whitespace-only, or longer than
 * `MAX_LEXICAL_QUERY_CHARS` after trimming). Skipping is not an error — the
 * query still gets its dense results.
 */
export function guardLexicalQueryText(queryText: string): string | null {
  const trimmed = queryText.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LEXICAL_QUERY_CHARS) {
    return null;
  }
  return trimmed;
}

/** "contributed" = lexical arm returned >= 1 row; "empty" = ran, found
 * nothing; "error" = threw and was swallowed (dense list returned). Mirrors
 * the `indexing_hybrid_lexical_arm_total{outcome}` counter (plan Phase 5). */
export type LexicalOutcome = "contributed" | "empty" | "error";

export interface HybridCandidates<T extends RankedRef> {
  fused: FusedRef<T>[];
  lexicalOutcome: LexicalOutcome;
}

/**
 * Pure orchestrator: runs `dense`, then `lexical` (sequentially — A1: one
 * tenant-scoped connection), fuses, truncates to `limit`. This is where the
 * "hybrid never fails a working query" rule lives (architecture rule 12): a
 * lexical failure is caught and the dense list is returned with outcome
 * `error`; a dense failure propagates untouched, exactly as dense-only search
 * does today, and the lexical thunk is never run.
 */
export async function gatherHybridCandidates<T extends RankedRef>(args: {
  dense: () => Promise<readonly T[]>;
  lexical: () => Promise<readonly T[]>;
  k?: number;
  limit: number;
}): Promise<HybridCandidates<T>> {
  const dense = await args.dense();

  let lexical: readonly T[] = [];
  let lexicalOutcome: LexicalOutcome;
  try {
    lexical = await args.lexical();
    lexicalOutcome = lexical.length > 0 ? "contributed" : "empty";
  } catch {
    lexicalOutcome = "error";
  }

  const fused = fuseRankedLists([dense, lexical], args.k).slice(0, Math.max(0, args.limit));
  return { fused, lexicalOutcome };
}
