// Config namespace: SEARCH_* (docs/plans/plan-phase-0.md §D3; architecture
// rule 13 — reads only its own module's env vars, never commingled with
// another module's namespace).
//
// This file does not exist before this phase (docs/plans/plan-phase-4.md
// "Deliverables" / "Cross-module wiring": "SEARCH_* config (ranking weights,
// HyDE timeout, overfetch factor, per-stage timeouts)" — new work, not an
// extension of an existing stub). Every knob here is a DRAFT tunable default
// per `@knowhow/search`'s own docs (`DEFAULT_RANKING_WEIGHTS`,
// `SEARCH_OVERFETCH_FACTOR/FLOOR/CAP`, `HYDE_TIMEOUT_MS`,
// `DEFAULT_SEARCH_LIMIT`) — the *orderings* those weights encode are
// normative (spec-search.md "Ranking model"), only the numbers are
// config-tunable; `search/domain`'s logic is unaffected by any value here.
//
// `hydeTimeoutMs` is the one per-stage timeout `search/app`'s `SearchDeps`
// actually exposes today (stage 2 — Embed/HyDE); `IndexQuery` port calls
// (stage 3/5) go through `callWithOneRetry` (retry, not a configurable
// timeout) — there is no second per-stage timeout knob to surface until
// search/ adds one.

import { resolveEvidenceMode, type EvidenceMode, type SearchDeps } from "@knowhow/search";
import { MAX_QUERY_REWRITES } from "@knowhow/enrichment";
import {
  DEFAULT_RANKING_WEIGHTS,
  DEFAULT_SEARCH_LIMIT,
  HYDE_TIMEOUT_MS,
  SEARCH_OVERFETCH_CAP,
  SEARCH_OVERFETCH_FACTOR,
  SEARCH_OVERFETCH_FLOOR,
  type RankingWeights,
} from "@knowhow/search";

import { enabledUnlessLiterallyFalse } from "./parse-boolean.js";
import { parseOptionalNonNegativeInteger, parseOptionalNumber, parseOptionalPositiveInteger } from "./parse-number.js";

export interface SearchRankingOverrides {
  scope?: Partial<RankingWeights["scope"]>;
  scopeNoFilter?: Partial<RankingWeights["scopeNoFilter"]>;
  trust?: Partial<RankingWeights["trust"]>;
  epistemic?: Partial<RankingWeights["epistemic"]>;
  staleness?: { halfLifeDaysByTier?: [number, number, number] };
  envRegion?: Partial<RankingWeights["envRegion"]>;
  components?: Partial<RankingWeights["components"]>;
}

export interface SearchConfig {
  overfetch: {
    factor?: number;
    floor?: number;
    cap?: number;
  };
  hydeTimeoutMs?: number;
  defaultLimit?: number;
  ranking: SearchRankingOverrides;
  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A6) — SEARCH_INFER_CONTEXT's consumption gate. Ships on the
  // documented `=== "true"` default-off convention (ENRICHMENT_ENABLED's
  // pattern, apps/server/src/config/enrichment.config.ts) — WP6 flips it to
  // the `enabledUnlessLiterallyFalse` default-on helper
  // (RECONCILIATION_ENABLED's pattern) once the golden-set/E2E/
  // both-provider check passes. Both existing conventions, no third one
  // invented (A6).
  inferQueryContext: boolean;
  // plan-workstream-6.md D1 — SEARCH_ADAPTIVE_ROUTING, opt-in (`=== "true"`),
  // default off: a lookup-route query skips HyDE and uses a reduced overfetch pool.
  adaptiveRouting: boolean;
  // plan-workstream-6.md D1/D4 — SEARCH_MULTI_QUERY: extra paraphrase arms,
  // integer 0..MAX_QUERY_REWRITES (0/unset = off).
  multiQueryRewrites: number;
  // D6 — SEARCH_MULTI_QUERY_CONTINUATION_MAX: rollback-drain aid; unset =
  // multiQueryRewrites. Same 0..MAX_QUERY_REWRITES validation.
  multiQueryContinuationMax?: number;
  // docs/plans/plan-cross-encoder-reranking.md Phase 3/4 — stage 4.5's
  // consumption gate. Shipped Phase 3 on the `=== "true"` default-off
  // convention (`ENRICHMENT_ENABLED`'s pattern); flipped in Phase 4
  // (2026-08-13) to the `enabledUnlessLiterallyFalse` default-on helper
  // (`RECONCILIATION_ENABLED`'s pattern) — the same convention swap
  // `SEARCH_INFER_CONTEXT` is documented to take at its own WP6 — once the
  // golden-set validation pass (real Postgres, real ONNX cross-encoder,
  // `SEARCH_RERANK_ENABLED=true` vs. the Phase 1 baseline) showed reranking
  // applies cleanly with zero fallbacks and no precision@10/MRR regression.
  rerankEnabled: boolean;
  rerankTopN?: number;
  rerankTimeoutMs?: number;
  // docs/plans/plan-workstream-2.md Phase 5 — SEARCH_LOW_SCORE_FLOOR, the
  // coverage-signal classification knob (Open question 3's recorded posture):
  // unset/blank = disabled (default — a score floor is a per-deployment
  // judgment because embedding score scales shift with the model, so no
  // default is shipped), a finite number = the threshold below which a
  // first-page search's top score is classified "low_score"
  // (search_query_outcome_total) and logged (the coverage-signal log in
  // main.ts's onQueryOutcome callback). Parsed via parseOptionalNumber's
  // existing fail-fast validator — absent/blank → undefined (disabled), a
  // non-numeric value throws at load time naming the variable. Consumed ONLY
  // in main.ts's callback: `search/` stays policy-free about what a "low"
  // score is (the plan's own composition-root-boundary note).
  lowScoreFloor?: number;
  // plan-rag-gaps-2026-12.md Phase 1 — SEARCH_SCOPE_FEATURES_ENABLED, default ON (`enabledUnlessLiterallyFalse`): the
  // `scope_match`/`in_scope_count` annotation and (Phase 2) strict `scope_mode`. Off = the fields vanish and output is
  // byte-identical to before.
  scopeFeaturesEnabled: boolean;
  // plan-rag-gaps-2026-12.md Phase 4 — SEARCH_EVIDENCE_MODE: `off` (default) | `observe` (level logged and counted only) |
  // `expose` (also on the wire). SEARCH_EVIDENCE_FLOOR: a floor on the pre-policy dense cosine, UNSET by default (it is
  // embedder-specific and needs the recorded 4a calibration). `expose` without a floor runs as `observe` (INV-E1).
  evidenceMode: EvidenceMode;
  evidenceFloor?: number;
  // plan-rag-gaps-2026-12.md Phase 5 — SEARCH_INJECTION_ANNOTATION_ENABLED, opt-in (`=== "true"`), default OFF until the false-positive rate is
  // measured (Q5). Read-time `injection_suspected` on search/fetch hits and synthesis citations; annotate only, never ranking.
  injectionAnnotationEnabled: boolean;
}

const EVIDENCE_MODES: readonly EvidenceMode[] = ["off", "observe", "expose"];

function parseEvidenceMode(raw: string | undefined): EvidenceMode {
  if (raw === undefined || raw.trim() === "") {
    return "off";
  }
  const value = raw.trim();
  if (!(EVIDENCE_MODES as readonly string[]).includes(value)) {
    throw new Error(`SEARCH_EVIDENCE_MODE must be one of ${EVIDENCE_MODES.join("|")}, got "${raw}"`);
  }
  return value as EvidenceMode;
}

/**
 * Startup messages for the evidence setting (INV-E1, E3), kept pure so they are testable and main.ts only logs them:
 * `error` when `expose` was requested without a floor (it runs as `observe`; startup never fails), and the one-time
 * `evidence_unknown_mode` warning when the signal is on but hybrid retrieval or multi-query makes it `unknown`.
 */
export function evidenceStartupMessages(
  config: Pick<SearchConfig, "evidenceMode" | "evidenceFloor" | "multiQueryRewrites">,
  hybridRetrievalEnabled: boolean,
): { error?: string; warning?: string } {
  const resolved = resolveEvidenceMode(config.evidenceMode, config.evidenceFloor);
  return {
    ...(resolved.downgraded
      ? { error: "SEARCH_EVIDENCE_MODE=expose needs SEARCH_EVIDENCE_FLOOR; running as observe (the level is not exposed on the wire)" }
      : {}),
    ...(resolved.mode !== "off" && (hybridRetrievalEnabled || config.multiQueryRewrites > 0)
      ? {
          warning:
            "evidence_unknown_mode: SEARCH_EVIDENCE_MODE is on but hybrid retrieval or SEARCH_MULTI_QUERY is active; the evidence level is `unknown` there because the pre-policy score is not a cosine",
        }
      : {}),
  };
}

function halfLifeTripleOrUndefined(raw: string | undefined): [number, number, number] | undefined {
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

function parseRewriteCount(name: string, raw: string | undefined): number | undefined {
  const value = parseOptionalNonNegativeInteger(name, raw);
  if (value !== undefined && value > MAX_QUERY_REWRITES) {
    throw new Error(`${name} must be an integer 0-${MAX_QUERY_REWRITES}, got "${raw}"`);
  }
  return value;
}

/**
 * plan-workstream-6.md D4/D10 — the hybrid x multi-query cross-config check,
 * shared by every `Search` construction site (main.ts, wiki-admin-cli) so none
 * can build the unsupported combination. Throws on hybrid retrieval with
 * multi-query on; returns a startup warning (not an error) when multi-query
 * is on with neither HNSW knob set, else `undefined`.
 */
export function checkMultiQueryCompatibility(
  config: Pick<SearchConfig, "multiQueryRewrites">,
  indexing: { hybridRetrievalEnabled: boolean; hnswEfSearch?: number; hnswIterativeScan?: unknown },
): string | undefined {
  if (config.multiQueryRewrites <= 0) {
    return undefined;
  }
  if (indexing.hybridRetrievalEnabled) {
    throw new Error(
      "SEARCH_MULTI_QUERY > 0 is unsupported with INDEXING_HYBRID_RETRIEVAL=true: hybrid baseScore is an opaque rank-fusion value that is not comparable across arms",
    );
  }
  if (indexing.hnswEfSearch === undefined && indexing.hnswIterativeScan === undefined) {
    return `SEARCH_MULTI_QUERY=${config.multiQueryRewrites} multiplies the dense arm ${config.multiQueryRewrites + 1}x and neither INDEXING_HNSW_EF_SEARCH nor INDEXING_HNSW_ITERATIVE_SCAN is set; the shipped exact statement seq-scans per arm (docs/ops/hosting.md)`;
  }
  return undefined;
}

export function loadSearchConfig(): SearchConfig {
  return {
    overfetch: {
      factor: parseOptionalNumber("SEARCH_OVERFETCH_FACTOR", process.env.SEARCH_OVERFETCH_FACTOR),
      floor: parseOptionalNumber("SEARCH_OVERFETCH_FLOOR", process.env.SEARCH_OVERFETCH_FLOOR),
      cap: parseOptionalNumber("SEARCH_OVERFETCH_CAP", process.env.SEARCH_OVERFETCH_CAP),
    },
    hydeTimeoutMs: parseOptionalNumber("SEARCH_HYDE_TIMEOUT_MS", process.env.SEARCH_HYDE_TIMEOUT_MS),
    defaultLimit: parseOptionalNumber("SEARCH_DEFAULT_LIMIT", process.env.SEARCH_DEFAULT_LIMIT),
    inferQueryContext: process.env.SEARCH_INFER_CONTEXT === "true",
    adaptiveRouting: process.env.SEARCH_ADAPTIVE_ROUTING === "true",
    multiQueryRewrites: parseRewriteCount("SEARCH_MULTI_QUERY", process.env.SEARCH_MULTI_QUERY) ?? 0,
    multiQueryContinuationMax: parseRewriteCount(
      "SEARCH_MULTI_QUERY_CONTINUATION_MAX",
      process.env.SEARCH_MULTI_QUERY_CONTINUATION_MAX,
    ),
    rerankEnabled: enabledUnlessLiterallyFalse(process.env.SEARCH_RERANK_ENABLED),
    // Positive-integer only (plan-audit finding, fixed 2026-08-13): a
    // negative value previously parsed without error, and search/app's
    // `ranked.slice(0, rerankTopN)` silently reinterprets a negative `end`
    // via JS's negative-end Array.slice semantics (`length + end`) instead
    // of erroring — a typo like `-1` would rerank nearly the whole
    // candidate window rather than the small window any plausible operator
    // intent means.
    rerankTopN: parseOptionalPositiveInteger("SEARCH_RERANK_TOP_N", process.env.SEARCH_RERANK_TOP_N),
    // Positive-integer only, same footgun as rerankTopN above (code-review
    // finding, fixed 2026-08-13): `0` previously parsed without error, and
    // `withTimeout(reranker.scorePairs(...), 0, ...)` schedules
    // `setTimeout(reject, 0)`, which fires before any real inference can
    // plausibly return — every rerank call would silently time out and fall
    // back to unmodified ranking despite `SEARCH_RERANK_ENABLED=true` looking
    // correctly configured.
    rerankTimeoutMs: parseOptionalPositiveInteger("SEARCH_RERANK_TIMEOUT_MS", process.env.SEARCH_RERANK_TIMEOUT_MS),
    // docs/plans/plan-workstream-2.md Phase 5 — the coverage-signal floor,
    // parsed with the same fail-fast validator as every numeric knob above
    // (unset/blank → undefined = disabled; non-numeric → load-time error
    // naming the variable). See the SearchConfig field's doc comment for why
    // there is no default value.
    lowScoreFloor: parseOptionalNumber("SEARCH_LOW_SCORE_FLOOR", process.env.SEARCH_LOW_SCORE_FLOOR),
    scopeFeaturesEnabled: enabledUnlessLiterallyFalse(process.env.SEARCH_SCOPE_FEATURES_ENABLED),
    evidenceMode: parseEvidenceMode(process.env.SEARCH_EVIDENCE_MODE),
    evidenceFloor: parseOptionalNumber("SEARCH_EVIDENCE_FLOOR", process.env.SEARCH_EVIDENCE_FLOOR),
    injectionAnnotationEnabled: process.env.SEARCH_INJECTION_ANNOTATION_ENABLED === "true",
    ranking: {
      scope: {
        exactProject: parseOptionalNumber(
          "SEARCH_RANKING_SCOPE_EXACT_PROJECT",
          process.env.SEARCH_RANKING_SCOPE_EXACT_PROJECT,
        ),
        group: parseOptionalNumber("SEARCH_RANKING_SCOPE_GROUP", process.env.SEARCH_RANKING_SCOPE_GROUP),
        global: parseOptionalNumber("SEARCH_RANKING_SCOPE_GLOBAL", process.env.SEARCH_RANKING_SCOPE_GLOBAL),
        differentProject: parseOptionalNumber(
          "SEARCH_RANKING_SCOPE_DIFFERENT_PROJECT",
          process.env.SEARCH_RANKING_SCOPE_DIFFERENT_PROJECT,
        ),
      },
      scopeNoFilter: {
        global: parseOptionalNumber(
          "SEARCH_RANKING_SCOPE_NO_FILTER_GLOBAL",
          process.env.SEARCH_RANKING_SCOPE_NO_FILTER_GLOBAL,
        ),
        group: parseOptionalNumber(
          "SEARCH_RANKING_SCOPE_NO_FILTER_GROUP",
          process.env.SEARCH_RANKING_SCOPE_NO_FILTER_GROUP,
        ),
        project: parseOptionalNumber(
          "SEARCH_RANKING_SCOPE_NO_FILTER_PROJECT",
          process.env.SEARCH_RANKING_SCOPE_NO_FILTER_PROJECT,
        ),
      },
      trust: {
        tier1: parseOptionalNumber("SEARCH_RANKING_TRUST_TIER1", process.env.SEARCH_RANKING_TRUST_TIER1),
        tier2: parseOptionalNumber("SEARCH_RANKING_TRUST_TIER2", process.env.SEARCH_RANKING_TRUST_TIER2),
        tier3: parseOptionalNumber("SEARCH_RANKING_TRUST_TIER3", process.env.SEARCH_RANKING_TRUST_TIER3),
      },
      epistemic: {
        statedDecided: parseOptionalNumber(
          "SEARCH_RANKING_EPISTEMIC_STATED_DECIDED",
          process.env.SEARCH_RANKING_EPISTEMIC_STATED_DECIDED,
        ),
        proposed: parseOptionalNumber(
          "SEARCH_RANKING_EPISTEMIC_PROPOSED",
          process.env.SEARCH_RANKING_EPISTEMIC_PROPOSED,
        ),
        opinion: parseOptionalNumber("SEARCH_RANKING_EPISTEMIC_OPINION", process.env.SEARCH_RANKING_EPISTEMIC_OPINION),
        questionSeeking: parseOptionalNumber(
          "SEARCH_RANKING_EPISTEMIC_QUESTION_SEEKING",
          process.env.SEARCH_RANKING_EPISTEMIC_QUESTION_SEEKING,
        ),
      },
      staleness: {
        halfLifeDaysByTier: halfLifeTripleOrUndefined(process.env.SEARCH_RANKING_STALENESS_HALF_LIFE_DAYS),
      },
      envRegion: {
        match: parseOptionalNumber("SEARCH_RANKING_ENV_REGION_MATCH", process.env.SEARCH_RANKING_ENV_REGION_MATCH),
        mismatch: parseOptionalNumber(
          "SEARCH_RANKING_ENV_REGION_MISMATCH",
          process.env.SEARCH_RANKING_ENV_REGION_MISMATCH,
        ),
      },
      // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
      // spec-fact-context.md axis 11) — same SEARCH_* weight-config pattern
      // as every group above.
      components: {
        overlap: parseOptionalNumber(
          "SEARCH_RANKING_COMPONENTS_OVERLAP",
          process.env.SEARCH_RANKING_COMPONENTS_OVERLAP,
        ),
        disjoint: parseOptionalNumber(
          "SEARCH_RANKING_COMPONENTS_DISJOINT",
          process.env.SEARCH_RANKING_COMPONENTS_DISJOINT,
        ),
      },
    },
  };
}

/**
 * Merges this config's overrides onto `@knowhow/search`'s
 * `DEFAULT_RANKING_WEIGHTS`, one level deep per weight group — an unset knob
 * keeps the shipped default. `RankingPolicy`'s orderings (spec-search.md
 * "Ranking model") are unaffected by any of this; only the numbers move.
 */
export function buildRankingWeights(config: SearchConfig): RankingWeights {
  return {
    scope: { ...DEFAULT_RANKING_WEIGHTS.scope, ...stripUndefined(config.ranking.scope) },
    scopeNoFilter: { ...DEFAULT_RANKING_WEIGHTS.scopeNoFilter, ...stripUndefined(config.ranking.scopeNoFilter) },
    trust: { ...DEFAULT_RANKING_WEIGHTS.trust, ...stripUndefined(config.ranking.trust) },
    epistemic: { ...DEFAULT_RANKING_WEIGHTS.epistemic, ...stripUndefined(config.ranking.epistemic) },
    staleness: {
      halfLifeDaysByTier:
        config.ranking.staleness?.halfLifeDaysByTier ?? DEFAULT_RANKING_WEIGHTS.staleness.halfLifeDaysByTier,
    },
    envRegion: { ...DEFAULT_RANKING_WEIGHTS.envRegion, ...stripUndefined(config.ranking.envRegion) },
    components: { ...DEFAULT_RANKING_WEIGHTS.components, ...stripUndefined(config.ranking.components) },
  };
}

/**
 * The config-derived subset of `SearchDeps`, shared by main.ts and
 * wiki-admin-cli.ts so both composition roots pass adaptiveRouting /
 * multiQueryRewrites (plan-workstream-6.md D1/D4/D6) identically.
 */
export function buildSearchTuning(config: SearchConfig) {
  return {
    hydeTimeoutMs: config.hydeTimeoutMs,
    overfetchFactor: config.overfetch.factor,
    overfetchFloor: config.overfetch.floor,
    overfetchCap: config.overfetch.cap,
    defaultLimit: config.defaultLimit,
    inferQueryContext: config.inferQueryContext,
    adaptiveRouting: config.adaptiveRouting,
    multiQueryRewrites: config.multiQueryRewrites,
    multiQueryContinuationMax: config.multiQueryContinuationMax,
    rerankEnabled: config.rerankEnabled,
    rerankTopN: config.rerankTopN,
    rerankTimeoutMs: config.rerankTimeoutMs,
    scopeFeaturesEnabled: config.scopeFeaturesEnabled,
    injectionAnnotationEnabled: config.injectionAnnotationEnabled,
    evidenceMode: resolveEvidenceMode(config.evidenceMode, config.evidenceFloor).mode,
    ...(config.evidenceFloor !== undefined ? { evidenceFloor: config.evidenceFloor } : {}),
  } satisfies Partial<SearchDeps>;
}

function stripUndefined<T extends object>(obj: T | undefined): Partial<T> {
  if (obj === undefined) {
    return {};
  }
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/** Re-exported so main.ts has one import site for both the shipped defaults and this config's fallbacks. */
export { SEARCH_OVERFETCH_CAP, SEARCH_OVERFETCH_FACTOR, SEARCH_OVERFETCH_FLOOR, HYDE_TIMEOUT_MS, DEFAULT_SEARCH_LIMIT };
