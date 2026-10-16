// Unit coverage for the search/ config loader (new this phase — no prior
// Phase-0 stub existed). Pure functions reading process.env / a plain config
// object, so per rule-testing rule 1 these need unit tests in the same
// change as the loader itself.

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_RANKING_WEIGHTS } from "@knowhow/search";

import { buildRankingWeights, loadSearchConfig, type SearchConfig } from "../config/search.config.js";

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
      adaptiveRouting: false,
      rerankEnabled: false,
    };

    expect(buildRankingWeights(minimalConfig)).toEqual(DEFAULT_RANKING_WEIGHTS);
  });
});
