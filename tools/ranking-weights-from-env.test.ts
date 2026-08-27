// Unit coverage for the mirrored SEARCH_RANKING_* merge logic in
// tools/golden-set-search-eval.ts's harness (Phase 1 of
// docs/plans/plan-cross-encoder-reranking.md). Per rule-testing.md rule 1
// ("New logic requires a unit test in the same change. No exceptions for
// 'small' functions with a branch or invariant"), this mirrored copy needs
// its own coverage even though the logic it mirrors
// (apps/server/src/config/search.config.ts's buildRankingWeights) is
// already unit-tested — the two are separate, independently-maintained
// functions, and a silent logic drift between them (e.g. a merge-depth
// change) would not be caught by the original's tests. Mirrors
// search.config.test.ts's own test shape for buildRankingWeights.
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_RANKING_WEIGHTS } from "@knowhow/search";

import {
  buildRankingWeightsFromEnv,
  halfLifeTripleOrUndefined,
  numberOrUndefined,
  positiveIntegerOrUndefined,
} from "./ranking-weights-from-env.js";

describe("numberOrUndefined", () => {
  it("returns undefined for an unset value", () => {
    expect(numberOrUndefined(undefined)).toBeUndefined();
  });

  it("parses a numeric string", () => {
    expect(numberOrUndefined("0.5")).toBe(0.5);
  });

  it("returns undefined for a blank string, rather than silently parsing to 0", () => {
    expect(numberOrUndefined("")).toBeUndefined();
    expect(numberOrUndefined("   ")).toBeUndefined();
  });

  it("throws a named config error for a non-numeric value, rather than silently returning NaN", () => {
    expect(() => numberOrUndefined("not-a-number", "SEARCH_RERANK_TOP_N")).toThrow(
      'SEARCH_RERANK_TOP_N must be a number, got "not-a-number"',
    );
  });
});

describe("positiveIntegerOrUndefined", () => {
  it("returns undefined for an unset value", () => {
    expect(positiveIntegerOrUndefined(undefined, "SEARCH_RERANK_TOP_N")).toBeUndefined();
  });

  it("parses a positive integer string", () => {
    expect(positiveIntegerOrUndefined("50", "SEARCH_RERANK_TOP_N")).toBe(50);
  });

  it("throws for zero, rather than silently accepting it", () => {
    expect(() => positiveIntegerOrUndefined("0", "SEARCH_RERANK_TIMEOUT_MS")).toThrow(
      'SEARCH_RERANK_TIMEOUT_MS must be a positive integer, got "0"',
    );
  });

  it("throws for a negative value, rather than silently accepting it", () => {
    expect(() => positiveIntegerOrUndefined("-1", "SEARCH_RERANK_TOP_N")).toThrow(
      'SEARCH_RERANK_TOP_N must be a positive integer, got "-1"',
    );
  });

  it("throws for a non-integer value", () => {
    expect(() => positiveIntegerOrUndefined("1.5", "SEARCH_RERANK_TOP_N")).toThrow(
      'SEARCH_RERANK_TOP_N must be a positive integer, got "1.5"',
    );
  });
});

describe("halfLifeTripleOrUndefined", () => {
  it("returns undefined when unset", () => {
    expect(halfLifeTripleOrUndefined(undefined)).toBeUndefined();
  });

  it("parses a valid comma-separated triple", () => {
    expect(halfLifeTripleOrUndefined("180,90,30")).toEqual([180, 90, 30]);
  });

  it("throws on a triple with the wrong number of parts", () => {
    expect(() => halfLifeTripleOrUndefined("180,90")).toThrow(/exactly three comma-separated numbers/);
  });

  it("throws on a triple containing a non-numeric part", () => {
    expect(() => halfLifeTripleOrUndefined("180,x,30")).toThrow(/exactly three comma-separated numbers/);
  });
});

describe("buildRankingWeightsFromEnv", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns the shipped defaults verbatim when no override is set", () => {
    expect(buildRankingWeightsFromEnv()).toEqual(DEFAULT_RANKING_WEIGHTS);
  });

  it("overrides only the specific knobs set, one level deep, leaving siblings at their default", () => {
    vi.stubEnv("SEARCH_RANKING_TRUST_TIER2", "0.5");

    const weights = buildRankingWeightsFromEnv();

    expect(weights.trust).toEqual({ ...DEFAULT_RANKING_WEIGHTS.trust, tier2: 0.5 });
    expect(weights.scope).toEqual(DEFAULT_RANKING_WEIGHTS.scope);
    expect(weights.epistemic).toEqual(DEFAULT_RANKING_WEIGHTS.epistemic);
    expect(weights.envRegion).toEqual(DEFAULT_RANKING_WEIGHTS.envRegion);
    expect(weights.components).toEqual(DEFAULT_RANKING_WEIGHTS.components);
  });

  it("overrides the staleness half-life triple as a whole when set", () => {
    vi.stubEnv("SEARCH_RANKING_STALENESS_HALF_LIFE_DAYS", "180,90,30");

    const weights = buildRankingWeightsFromEnv();

    expect(weights.staleness.halfLifeDaysByTier).toEqual([180, 90, 30]);
  });

  it("reproduces this plan's own Phase 1 pass-2 tuning-pass weights exactly", () => {
    // Regression test for the specific override set docs/plans/plan-cross-
    // encoder-reranking.md's "Phase 1 result" section records using — pins
    // the mirrored merge logic against the real values that produced that
    // recorded precision@10/MRR comparison.
    vi.stubEnv("SEARCH_RANKING_TRUST_TIER2", "0.5");
    vi.stubEnv("SEARCH_RANKING_TRUST_TIER3", "0.15");
    vi.stubEnv("SEARCH_RANKING_STALENESS_HALF_LIFE_DAYS", "180,90,30");
    vi.stubEnv("SEARCH_RANKING_SCOPE_DIFFERENT_PROJECT", "0.05");
    vi.stubEnv("SEARCH_RANKING_EPISTEMIC_OPINION", "0.4");

    const weights = buildRankingWeightsFromEnv();

    expect(weights.trust).toEqual({ ...DEFAULT_RANKING_WEIGHTS.trust, tier2: 0.5, tier3: 0.15 });
    expect(weights.staleness.halfLifeDaysByTier).toEqual([180, 90, 30]);
    expect(weights.scope).toEqual({ ...DEFAULT_RANKING_WEIGHTS.scope, differentProject: 0.05 });
    expect(weights.epistemic).toEqual({ ...DEFAULT_RANKING_WEIGHTS.epistemic, opinion: 0.4 });
  });
});
