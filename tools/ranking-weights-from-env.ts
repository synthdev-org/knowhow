// Pure, side-effect-free env-var parsing for tools/golden-set-search-eval.ts
// (Phase 1 of docs/plans/plan-cross-encoder-reranking.md — "make the
// existing harness capable of an actual ranking-weight tuning pass").
// Mirrors apps/server/src/config/search.config.ts's
// numberOrUndefined/halfLifeTripleOrUndefined/stripUndefined/
// buildRankingWeights exactly (same env var names, same one-level-deep
// merge onto DEFAULT_RANKING_WEIGHTS) rather than importing it —
// tools/eval-support.ts's header comment states the established local
// convention: apps/server's composition root "is not an importable
// package", so this repo's own eval scripts mirror main.ts's/its configs'
// wiring logic instead of reaching across that boundary (buildRawChatModel
// in eval-support.ts already follows the same pattern for
// selectRawChatModel). This is a duplicate, not a shared import — see the
// plan's "Known limitation" note on the two copies needing to stay in
// agreement.
//
// Pulled into its own file (rather than staying inline in
// golden-set-search-eval.ts, where it started) so it can be unit-tested in
// isolation: golden-set-search-eval.ts calls `main()` unconditionally at
// module load time (it connects to a real Postgres instance), so importing
// that file directly from a test would attempt a live DB connection. This
// file has no such side effect — pure functions only, safe to import from
// a test (plan-audit finding, fixed 2026-08-13: the mirrored merge logic
// had zero unit-test coverage of its own, a real logic-drift risk per
// rule-testing.md rule 1, even though it duplicates already-tested logic
// in search.config.ts).
import { DEFAULT_RANKING_WEIGHTS, type RankingWeights } from "@knowhow/search";

/** Mirrors apps/server/src/config/parse-number.ts's `parseOptionalNumber`
 * exactly: blank/unset stays `undefined` (so `Number("") === 0` never
 * silently zeroes a knob) and a non-numeric value throws, naming the
 * offending raw string, rather than producing a silent `NaN` that only
 * explodes wherever the value is later consumed (plan-audit finding, fixed
 * 2026-08-13 — this copy previously used a bare `Number(raw)`, diverging
 * from production's parsing for exactly the env vars this harness exists to
 * mirror). `name` is optional so every pre-existing positional call site
 * (`numberOrUndefined(process.env.SEARCH_RANKING_...)`) keeps compiling
 * unchanged; pass it for a more specific error message. */
export function numberOrUndefined(raw: string | undefined, name = "numeric env var"): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`${name} must be a number, got "${raw}"`);
  }
  return value;
}

/** Mirrors apps/server/src/config/parse-number.ts's `parseOptionalPositiveInteger`
 * exactly: a present value must be an integer >= 1 or this throws, naming
 * the offending raw string — `SEARCH_RERANK_TOP_N`/`SEARCH_RERANK_TIMEOUT_MS`/
 * `RERANKING_MAX_CONCURRENT` are all counts/caps/window-sizes where a
 * negative or zero value is a config footgun, not a valid setting (a
 * negative `SEARCH_RERANK_TOP_N` is silently reinterpreted by
 * `Array.slice`'s negative-end semantics instead of erroring; a zero
 * `SEARCH_RERANK_TIMEOUT_MS` fires an instant `setTimeout(reject, 0)`,
 * silently forcing every rerank call to fall back — see
 * search.config.ts's/reranking.config.ts's own comments for the same two
 * footguns this mirrors). This harness previously used the permissive
 * `numberOrUndefined` for these three env vars, so a typo'd negative/zero
 * value produced a silently-wrong golden-set run instead of the fail-fast
 * error production gives (code-review finding, fixed 2026-08-13). */
export function positiveIntegerOrUndefined(raw: string | undefined, name: string): number | undefined {
  const value = numberOrUndefined(raw, name);
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

export function halfLifeTripleOrUndefined(raw: string | undefined): [number, number, number] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const parts = raw.split(",").map((part) => Number(part.trim()));
  if (parts.length !== 3 || parts.some((part) => Number.isNaN(part))) {
    throw new Error(
      `SEARCH_RANKING_STALENESS_HALF_LIFE_DAYS must be exactly three comma-separated numbers (tier1,tier2,tier3), got "${raw}"`,
    );
  }
  return [parts[0]!, parts[1]!, parts[2]!];
}

export function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/** Reads SEARCH_RANKING_* env vars and merges them onto DEFAULT_RANKING_WEIGHTS,
 * one level deep per weight group — an unset knob keeps the shipped default.
 * Mirrors search.config.ts's buildRankingWeights(loadSearchConfig()) composition. */
export function buildRankingWeightsFromEnv(): RankingWeights {
  return {
    scope: {
      ...DEFAULT_RANKING_WEIGHTS.scope,
      ...stripUndefined({
        exactProject: numberOrUndefined(process.env.SEARCH_RANKING_SCOPE_EXACT_PROJECT),
        group: numberOrUndefined(process.env.SEARCH_RANKING_SCOPE_GROUP),
        global: numberOrUndefined(process.env.SEARCH_RANKING_SCOPE_GLOBAL),
        differentProject: numberOrUndefined(process.env.SEARCH_RANKING_SCOPE_DIFFERENT_PROJECT),
      }),
    },
    scopeNoFilter: {
      ...DEFAULT_RANKING_WEIGHTS.scopeNoFilter,
      ...stripUndefined({
        global: numberOrUndefined(process.env.SEARCH_RANKING_SCOPE_NO_FILTER_GLOBAL),
        group: numberOrUndefined(process.env.SEARCH_RANKING_SCOPE_NO_FILTER_GROUP),
        project: numberOrUndefined(process.env.SEARCH_RANKING_SCOPE_NO_FILTER_PROJECT),
      }),
    },
    trust: {
      ...DEFAULT_RANKING_WEIGHTS.trust,
      ...stripUndefined({
        tier1: numberOrUndefined(process.env.SEARCH_RANKING_TRUST_TIER1),
        tier2: numberOrUndefined(process.env.SEARCH_RANKING_TRUST_TIER2),
        tier3: numberOrUndefined(process.env.SEARCH_RANKING_TRUST_TIER3),
      }),
    },
    epistemic: {
      ...DEFAULT_RANKING_WEIGHTS.epistemic,
      ...stripUndefined({
        statedDecided: numberOrUndefined(process.env.SEARCH_RANKING_EPISTEMIC_STATED_DECIDED),
        proposed: numberOrUndefined(process.env.SEARCH_RANKING_EPISTEMIC_PROPOSED),
        opinion: numberOrUndefined(process.env.SEARCH_RANKING_EPISTEMIC_OPINION),
        questionSeeking: numberOrUndefined(process.env.SEARCH_RANKING_EPISTEMIC_QUESTION_SEEKING),
      }),
    },
    staleness: {
      halfLifeDaysByTier:
        halfLifeTripleOrUndefined(process.env.SEARCH_RANKING_STALENESS_HALF_LIFE_DAYS) ??
        DEFAULT_RANKING_WEIGHTS.staleness.halfLifeDaysByTier,
    },
    envRegion: {
      ...DEFAULT_RANKING_WEIGHTS.envRegion,
      ...stripUndefined({
        match: numberOrUndefined(process.env.SEARCH_RANKING_ENV_REGION_MATCH),
        mismatch: numberOrUndefined(process.env.SEARCH_RANKING_ENV_REGION_MISMATCH),
      }),
    },
    components: {
      ...DEFAULT_RANKING_WEIGHTS.components,
      ...stripUndefined({
        overlap: numberOrUndefined(process.env.SEARCH_RANKING_COMPONENTS_OVERLAP),
        disjoint: numberOrUndefined(process.env.SEARCH_RANKING_COMPONENTS_DISJOINT),
      }),
    },
  };
}
