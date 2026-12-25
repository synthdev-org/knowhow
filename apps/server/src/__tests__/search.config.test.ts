// Unit coverage for the search/ config loader (new this phase — no prior
// Phase-0 stub existed). Pure functions reading process.env / a plain config
// object, so per rule-testing rule 1 these need unit tests in the same
// change as the loader itself.

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_RANKING_WEIGHTS } from "@knowhow/search";

import { buildRankingWeights, buildSearchTuning, evidenceStartupMessages, loadSearchConfig, type SearchConfig } from "../config/search.config.js";

describe("loadSearchConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns all-undefined knobs when nothing is set", () => {
    const config = loadSearchConfig();

    expect(config.overfetch).toEqual({ factor: undefined, floor: undefined, cap: undefined });
    expect(config.hydeTimeoutMs).toBeUndefined();
    expect(config.defaultLimit).toBeUndefined();
    expect(config.ranking.staleness?.halfLifeDaysByTier).toBeUndefined();
  });

  it("parses overfetch/HyDE/limit knobs to numbers when set", () => {
    vi.stubEnv("SEARCH_OVERFETCH_FACTOR", "8");
    vi.stubEnv("SEARCH_OVERFETCH_FLOOR", "20");
    vi.stubEnv("SEARCH_OVERFETCH_CAP", "300");
    vi.stubEnv("SEARCH_HYDE_TIMEOUT_MS", "1500");
    vi.stubEnv("SEARCH_DEFAULT_LIMIT", "25");

    const config = loadSearchConfig();

    expect(config.overfetch).toEqual({ factor: 8, floor: 20, cap: 300 });
    expect(config.hydeTimeoutMs).toBe(1500);
    expect(config.defaultLimit).toBe(25);
  });

  it("parses the staleness half-life triple from a comma-separated env var", () => {
    vi.stubEnv("SEARCH_RANKING_STALENESS_HALF_LIFE_DAYS", "100,50,25");

    expect(loadSearchConfig().ranking.staleness?.halfLifeDaysByTier).toEqual([100, 50, 25]);
  });

  it("throws for a malformed staleness half-life triple", () => {
    vi.stubEnv("SEARCH_RANKING_STALENESS_HALF_LIFE_DAYS", "100,50");

    expect(() => loadSearchConfig()).toThrow(/exactly three comma-separated numbers/);
  });

  it("throws when any half-life value is non-numeric, even if the other two parse fine", () => {
    vi.stubEnv("SEARCH_RANKING_STALENESS_HALF_LIFE_DAYS", "100,50,notanumber");

    expect(() => loadSearchConfig()).toThrow(/exactly three comma-separated numbers/);
  });

  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A6) — SEARCH_INFER_CONTEXT ships on the `=== "true"`
  // default-off convention (ENRICHMENT_ENABLED's pattern) — both branches of
  // the equality check exercised, same convention enrichment.config.test.ts
  // already follows for its own `=== "true"` flag.
  it("enables adaptive routing only when SEARCH_ADAPTIVE_ROUTING is exactly 'true'", () => {
    vi.stubEnv("SEARCH_ADAPTIVE_ROUTING", undefined);
    expect(loadSearchConfig().adaptiveRouting).toBe(false);
    vi.stubEnv("SEARCH_ADAPTIVE_ROUTING", "1");
    expect(loadSearchConfig().adaptiveRouting).toBe(false);
    vi.stubEnv("SEARCH_ADAPTIVE_ROUTING", "true");
    expect(loadSearchConfig().adaptiveRouting).toBe(true);
  });

  it("enables query-context inference when SEARCH_INFER_CONTEXT is exactly 'true'", () => {
    vi.stubEnv("SEARCH_INFER_CONTEXT", "true");
    expect(loadSearchConfig().inferQueryContext).toBe(true);
  });

  it("disables query-context inference when SEARCH_INFER_CONTEXT is unset", () => {
    vi.stubEnv("SEARCH_INFER_CONTEXT", undefined);
    expect(loadSearchConfig().inferQueryContext).toBe(false);
  });

  it("disables query-context inference when SEARCH_INFER_CONTEXT is 'false'", () => {
    vi.stubEnv("SEARCH_INFER_CONTEXT", "false");
    expect(loadSearchConfig().inferQueryContext).toBe(false);
  });

  it("disables query-context inference when SEARCH_INFER_CONTEXT is a non-'true' string", () => {
    vi.stubEnv("SEARCH_INFER_CONTEXT", "TRUE");
    expect(loadSearchConfig().inferQueryContext).toBe(false);
  });

  // docs/plans/plan-cross-encoder-reranking.md Phase 4 (2026-08-13) —
  // SEARCH_RERANK_ENABLED flipped from Phase 3's `=== "true"` default-off
  // convention to the `enabledUnlessLiterallyFalse` default-on convention
  // (RECONCILIATION_ENABLED's pattern), once the golden-set validation pass
  // showed reranking applies cleanly with no precision@10/MRR regression.
  // Same three cases reconciliation.config.test.ts exercises for that helper.
  it("disables reranking only on the literal string 'false'", () => {
    vi.stubEnv("SEARCH_RERANK_ENABLED", "false");
    expect(loadSearchConfig().rerankEnabled).toBe(false);
  });

  it("stays enabled when SEARCH_RERANK_ENABLED is unset", () => {
    vi.stubEnv("SEARCH_RERANK_ENABLED", undefined);
    expect(loadSearchConfig().rerankEnabled).toBe(true);
  });

  it("stays enabled for a typo'd value instead of silently disabling", () => {
    vi.stubEnv("SEARCH_RERANK_ENABLED", "flase");
    expect(loadSearchConfig().rerankEnabled).toBe(true);
  });

  // plan-rag-gaps-2026-12.md Phase 1 (INV-X3): one default-on switch for scope annotation and strict mode.
  it("SEARCH_SCOPE_FEATURES_ENABLED is on by default and off only for the literal 'false'", () => {
    vi.stubEnv("SEARCH_SCOPE_FEATURES_ENABLED", undefined);
    expect(loadSearchConfig().scopeFeaturesEnabled).toBe(true);
    vi.stubEnv("SEARCH_SCOPE_FEATURES_ENABLED", "flase");
    expect(loadSearchConfig().scopeFeaturesEnabled).toBe(true);
    vi.stubEnv("SEARCH_SCOPE_FEATURES_ENABLED", "false");
    expect(loadSearchConfig().scopeFeaturesEnabled).toBe(false);
  });

  // plan-rag-gaps-2026-12.md Phase 5 (Q5, INV-X3): opt-in, default off, on only for the literal 'true'.
  it("SEARCH_INJECTION_ANNOTATION_ENABLED is off by default and on only for the literal 'true'", () => {
    vi.stubEnv("SEARCH_INJECTION_ANNOTATION_ENABLED", undefined);
    expect(loadSearchConfig().injectionAnnotationEnabled).toBe(false);
    for (const raw of ["TRUE", "1", "yes", ""]) {
      vi.stubEnv("SEARCH_INJECTION_ANNOTATION_ENABLED", raw);
      expect(loadSearchConfig().injectionAnnotationEnabled, raw).toBe(false);
    }
    vi.stubEnv("SEARCH_INJECTION_ANNOTATION_ENABLED", "true");
    expect(loadSearchConfig().injectionAnnotationEnabled).toBe(true);
    expect(buildSearchTuning(loadSearchConfig())).toMatchObject({ injectionAnnotationEnabled: true });
  });

  // plan-rag-gaps-2026-12.md Phase 4 (INV-E1, E3, X3).
  it("SEARCH_EVIDENCE_MODE defaults to off and the floor to unset", () => {
    vi.stubEnv("SEARCH_EVIDENCE_MODE", undefined);
    vi.stubEnv("SEARCH_EVIDENCE_FLOOR", undefined);
    const config = loadSearchConfig();
    expect(config.evidenceMode).toBe("off");
    expect(config.evidenceFloor).toBeUndefined();
    expect(buildSearchTuning(config)).toMatchObject({ evidenceMode: "off" });
    expect("evidenceFloor" in buildSearchTuning(config)).toBe(false);
  });

  it("parses each evidence mode and the floor, and rejects an unknown mode at load time", () => {
    vi.stubEnv("SEARCH_EVIDENCE_FLOOR", "0.42");
    for (const mode of ["off", "observe", "expose"]) {
      vi.stubEnv("SEARCH_EVIDENCE_MODE", mode);
      expect(loadSearchConfig()).toMatchObject({ evidenceMode: mode, evidenceFloor: 0.42 });
    }
    vi.stubEnv("SEARCH_EVIDENCE_MODE", "exposed");
    expect(() => loadSearchConfig()).toThrow(/SEARCH_EVIDENCE_MODE/);
  });

  it("runs expose without a floor as observe, logs an error message and never fails startup (INV-E1)", () => {
    vi.stubEnv("SEARCH_EVIDENCE_MODE", "expose");
    vi.stubEnv("SEARCH_EVIDENCE_FLOOR", undefined);
    const config = loadSearchConfig();
    expect(buildSearchTuning(config).evidenceMode).toBe("observe");
    expect(evidenceStartupMessages(config, false).error).toMatch(/SEARCH_EVIDENCE_FLOOR/);
    vi.stubEnv("SEARCH_EVIDENCE_FLOOR", "0.4");
    const withFloor = loadSearchConfig();
    expect(buildSearchTuning(withFloor).evidenceMode).toBe("expose");
    expect(evidenceStartupMessages(withFloor, false).error).toBeUndefined();
  });

  it("warns evidence_unknown_mode when the signal is on under hybrid retrieval or multi-query, and not otherwise", () => {
    const base = { evidenceFloor: 0.4, multiQueryRewrites: 0 };
    expect(evidenceStartupMessages({ ...base, evidenceMode: "observe" }, true).warning).toMatch(/evidence_unknown_mode/);
    expect(evidenceStartupMessages({ ...base, evidenceMode: "expose", multiQueryRewrites: 2 }, false).warning).toMatch(/evidence_unknown_mode/);
    expect(evidenceStartupMessages({ ...base, evidenceMode: "off" }, true).warning).toBeUndefined();
    expect(evidenceStartupMessages({ ...base, evidenceMode: "observe" }, false).warning).toBeUndefined();
  });

  it("parses SEARCH_RERANK_TOP_N/TIMEOUT_MS to numbers when set", () => {
    vi.stubEnv("SEARCH_RERANK_TOP_N", "75");
    vi.stubEnv("SEARCH_RERANK_TIMEOUT_MS", "500");

    const config = loadSearchConfig();

    expect(config.rerankTopN).toBe(75);
    expect(config.rerankTimeoutMs).toBe(500);
  });

  it("leaves SEARCH_RERANK_TOP_N/TIMEOUT_MS undefined when unset", () => {
    const config = loadSearchConfig();

    expect(config.rerankTopN).toBeUndefined();
    expect(config.rerankTimeoutMs).toBeUndefined();
  });

  // Plan-audit finding, fixed 2026-08-13: SEARCH_RERANK_TOP_N previously only
  // validated finiteness, so a negative value parsed successfully and later
  // hit `ranked.slice(0, rerankTopN)`'s negative-end Array.slice semantics
  // (search.ts) instead of failing fast at config-load time.
  it("throws for a negative SEARCH_RERANK_TOP_N instead of silently reranking almost the whole window", () => {
    vi.stubEnv("SEARCH_RERANK_TOP_N", "-1");

    expect(() => loadSearchConfig()).toThrow(/SEARCH_RERANK_TOP_N must be a positive integer/);
  });

  it("throws for a zero SEARCH_RERANK_TOP_N", () => {
    vi.stubEnv("SEARCH_RERANK_TOP_N", "0");

    expect(() => loadSearchConfig()).toThrow(/SEARCH_RERANK_TOP_N must be a positive integer/);
  });

  it("throws for a non-integer SEARCH_RERANK_TOP_N", () => {
    vi.stubEnv("SEARCH_RERANK_TOP_N", "10.5");

    expect(() => loadSearchConfig()).toThrow(/SEARCH_RERANK_TOP_N must be a positive integer/);
  });

  // Plan-audit finding, fixed 2026-08-13: `search.config.ts` moved every
  // SEARCH_* numeric knob from a bare `Number(raw)` (silent NaN on garbage
  // input) onto the shared `parseOptionalNumber` (throws at load time). This
  // is a deliberate fail-fast tradeoff — a malformed value now stops the
  // server at startup instead of degrading silently at query time — asserted
  // here so the behavior is pinned, not just implied by parseOptionalNumber's
  // own generic test suite.
  it("fails fast at load time for a malformed SEARCH_* numeric var instead of degrading silently at query time", () => {
    vi.stubEnv("SEARCH_OVERFETCH_FACTOR", "not-a-number");

    expect(() => loadSearchConfig()).toThrow(/SEARCH_OVERFETCH_FACTOR.*"not-a-number"/);
  });

  it("trims surrounding whitespace from each half-life value before parsing", () => {
    vi.stubEnv("SEARCH_RANKING_STALENESS_HALF_LIFE_DAYS", " 100 , 50 , 25 ");

    expect(loadSearchConfig().ranking.staleness?.halfLifeDaysByTier).toEqual([100, 50, 25]);
  });

  it("parses scope ranking knobs from their own SEARCH_RANKING_SCOPE_* env vars", () => {
    vi.stubEnv("SEARCH_RANKING_SCOPE_EXACT_PROJECT", "1.1");
    vi.stubEnv("SEARCH_RANKING_SCOPE_GROUP", "2.2");
    vi.stubEnv("SEARCH_RANKING_SCOPE_GLOBAL", "3.3");
    vi.stubEnv("SEARCH_RANKING_SCOPE_DIFFERENT_PROJECT", "4.4");

    expect(loadSearchConfig().ranking.scope).toEqual({
      exactProject: 1.1,
      group: 2.2,
      global: 3.3,
      differentProject: 4.4,
    });
  });

  it("parses scopeNoFilter ranking knobs from their own SEARCH_RANKING_SCOPE_NO_FILTER_* env vars", () => {
    vi.stubEnv("SEARCH_RANKING_SCOPE_NO_FILTER_GLOBAL", "5");
    vi.stubEnv("SEARCH_RANKING_SCOPE_NO_FILTER_GROUP", "6");
    vi.stubEnv("SEARCH_RANKING_SCOPE_NO_FILTER_PROJECT", "7");

    expect(loadSearchConfig().ranking.scopeNoFilter).toEqual({
      global: 5,
      group: 6,
      project: 7,
    });
  });

  it("parses epistemic ranking knobs from their own SEARCH_RANKING_EPISTEMIC_* env vars", () => {
    vi.stubEnv("SEARCH_RANKING_EPISTEMIC_STATED_DECIDED", "1");
    vi.stubEnv("SEARCH_RANKING_EPISTEMIC_PROPOSED", "0.8");
    vi.stubEnv("SEARCH_RANKING_EPISTEMIC_OPINION", "0.5");
    vi.stubEnv("SEARCH_RANKING_EPISTEMIC_QUESTION_SEEKING", "0.2");

    expect(loadSearchConfig().ranking.epistemic).toEqual({
      statedDecided: 1,
      proposed: 0.8,
      opinion: 0.5,
      questionSeeking: 0.2,
    });
  });

  it("parses envRegion ranking knobs from their own SEARCH_RANKING_ENV_REGION_* env vars", () => {
    vi.stubEnv("SEARCH_RANKING_ENV_REGION_MATCH", "1");
    vi.stubEnv("SEARCH_RANKING_ENV_REGION_MISMATCH", "-1");

    expect(loadSearchConfig().ranking.envRegion).toEqual({
      match: 1,
      mismatch: -1,
    });
  });

  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md, WP4)
  // — same SEARCH_* weight-config pattern as envRegion above.
  it("parses components ranking knobs from their own SEARCH_RANKING_COMPONENTS_* env vars", () => {
    vi.stubEnv("SEARCH_RANKING_COMPONENTS_OVERLAP", "1");
    vi.stubEnv("SEARCH_RANKING_COMPONENTS_DISJOINT", "0.4");

    expect(loadSearchConfig().ranking.components).toEqual({
      overlap: 1,
      disjoint: 0.4,
    });
  });
});

describe("buildRankingWeights", () => {
  it("returns the shipped defaults verbatim when no override is set", () => {
    expect(buildRankingWeights(loadSearchConfig())).toEqual(DEFAULT_RANKING_WEIGHTS);
  });

  it("overrides only the specific knobs set, one level deep, leaving siblings at their default", () => {
    vi.stubEnv("SEARCH_RANKING_TRUST_TIER1", "0.5");

    const weights = buildRankingWeights(loadSearchConfig());

    expect(weights.trust).toEqual({ ...DEFAULT_RANKING_WEIGHTS.trust, tier1: 0.5 });
    expect(weights.scope).toEqual(DEFAULT_RANKING_WEIGHTS.scope);
    expect(weights.epistemic).toEqual(DEFAULT_RANKING_WEIGHTS.epistemic);
    expect(weights.envRegion).toEqual(DEFAULT_RANKING_WEIGHTS.envRegion);
    expect(weights.components).toEqual(DEFAULT_RANKING_WEIGHTS.components);

    vi.unstubAllEnvs();
  });

  it("overrides the staleness half-life triple as a whole when set", () => {
    vi.stubEnv("SEARCH_RANKING_STALENESS_HALF_LIFE_DAYS", "100,50,25");

    const weights = buildRankingWeights(loadSearchConfig());

    expect(weights.staleness.halfLifeDaysByTier).toEqual([100, 50, 25]);
  });

  it("falls back to defaults for every ranking group, including staleness, when the ranking overrides object omits them entirely", () => {
    // Distinct from loadSearchConfig()'s output: that always populates each
    // group (scope, trust, staleness, ...) with an object whose individual
    // knobs may be undefined. Here the groups themselves are absent, which is
    // what actually exercises stripUndefined's `obj === undefined` guard and
    // buildRankingWeights' `config.ranking.staleness?.` optional chain.
    const minimalConfig: SearchConfig = {
      overfetch: {},
      ranking: {},
      inferQueryContext: false,
      multiQueryRewrites: 0,
      evidenceMode: "off",
      adaptiveRouting: false,
      rerankEnabled: false,
      scopeFeaturesEnabled: true,
      injectionAnnotationEnabled: false,
    };

    expect(buildRankingWeights(minimalConfig)).toEqual(DEFAULT_RANKING_WEIGHTS);
  });
});
