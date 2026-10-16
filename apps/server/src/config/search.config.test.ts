// Unit coverage for SEARCH_LOW_SCORE_FLOOR's parsing in the search/ config
// loader (docs/plans/plan-workstream-2.md Phase 5). Scoped to the floor knob:
// the loader's other knobs predate this phase and the shared validators they
// use are covered by parse-number's own tests. Mirrors
// reconciliation.config.test.ts's env-clearing style — the one variable under
// test is deleted before each case, so a value leaked from another test or
// the environment can never masquerade as a default.
import { afterEach, describe, expect, it } from "vitest";

import { buildSearchTuning, checkMultiQueryCompatibility, loadSearchConfig } from "./search.config.js";

function clearLowScoreFloorEnv(): void {
  delete process.env.SEARCH_LOW_SCORE_FLOOR;
}

afterEach(() => {
  clearLowScoreFloorEnv();
});

describe("loadSearchConfig lowScoreFloor (SEARCH_LOW_SCORE_FLOOR)", () => {
  it("defaults to undefined (disabled) when SEARCH_LOW_SCORE_FLOOR is unset — no shipped floor, per Open question 3's recorded posture", () => {
    clearLowScoreFloorEnv();
    expect(loadSearchConfig().lowScoreFloor).toBeUndefined();
  });

  it("treats a set-but-blank value as disabled, not as 0", () => {
    clearLowScoreFloorEnv();
    process.env.SEARCH_LOW_SCORE_FLOOR = "";
    expect(loadSearchConfig().lowScoreFloor).toBeUndefined();
  });

  it("treats a whitespace-only value as disabled", () => {
    clearLowScoreFloorEnv();
    process.env.SEARCH_LOW_SCORE_FLOOR = "   ";
    expect(loadSearchConfig().lowScoreFloor).toBeUndefined();
  });

  it("parses a fractional floor", () => {
    clearLowScoreFloorEnv();
    process.env.SEARCH_LOW_SCORE_FLOOR = "0.05";
    expect(loadSearchConfig().lowScoreFloor).toBe(0.05);
  });

  it("parses a negative floor — polarity is a per-deployment judgment, only non-numeric values are invalid", () => {
    clearLowScoreFloorEnv();
    process.env.SEARCH_LOW_SCORE_FLOOR = "-1";
    expect(loadSearchConfig().lowScoreFloor).toBe(-1);
  });

  it("throws a named config error for a non-numeric value (fail fast at load time)", () => {
    clearLowScoreFloorEnv();
    process.env.SEARCH_LOW_SCORE_FLOOR = "not-a-number";
    expect(() => loadSearchConfig()).toThrow(/^SEARCH_LOW_SCORE_FLOOR must be a number, got "not-a-number"$/);
  });
});

describe("SEARCH_MULTI_QUERY / SEARCH_MULTI_QUERY_CONTINUATION_MAX (plan-workstream-6.md D1/D6)", () => {
  const saved = { mq: process.env.SEARCH_MULTI_QUERY, cap: process.env.SEARCH_MULTI_QUERY_CONTINUATION_MAX };
  afterEach(() => {
    for (const [k, v] of [["SEARCH_MULTI_QUERY", saved.mq], ["SEARCH_MULTI_QUERY_CONTINUATION_MAX", saved.cap]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("defaults to off with no continuation cap", () => {
    delete process.env.SEARCH_MULTI_QUERY;
    delete process.env.SEARCH_MULTI_QUERY_CONTINUATION_MAX;
    const c = loadSearchConfig();
    expect([c.multiQueryRewrites, c.multiQueryContinuationMax]).toEqual([0, undefined]);
  });

  it("accepts 0 through 3 for both variables", () => {
    process.env.SEARCH_MULTI_QUERY = "0";
    process.env.SEARCH_MULTI_QUERY_CONTINUATION_MAX = "3";
    const c = loadSearchConfig();
    expect([c.multiQueryRewrites, c.multiQueryContinuationMax]).toEqual([0, 3]);
  });

  it.each(["4", "-1", "1.5", "x"])("rejects SEARCH_MULTI_QUERY=%s at load time", (value) => {
    process.env.SEARCH_MULTI_QUERY = value;
    expect(() => loadSearchConfig()).toThrow(/SEARCH_MULTI_QUERY/);
  });

  it("rejects a continuation cap above the rewrite maximum", () => {
    delete process.env.SEARCH_MULTI_QUERY;
    process.env.SEARCH_MULTI_QUERY_CONTINUATION_MAX = "4";
    expect(() => loadSearchConfig()).toThrow(/SEARCH_MULTI_QUERY_CONTINUATION_MAX/);
  });
});

describe("checkMultiQueryCompatibility (D4/D10)", () => {
  it("is silent when multi-query is off, even with hybrid on", () => {
    expect(checkMultiQueryCompatibility({ multiQueryRewrites: 0 }, { hybridRetrievalEnabled: true })).toBeUndefined();
  });
  it("throws for hybrid x multi-query", () => {
    expect(() => checkMultiQueryCompatibility({ multiQueryRewrites: 1 }, { hybridRetrievalEnabled: true })).toThrow(/HYBRID/);
  });
  it("warns, not throws, with neither HNSW knob and is silent with one", () => {
    expect(checkMultiQueryCompatibility({ multiQueryRewrites: 2 }, { hybridRetrievalEnabled: false })).toMatch(/HNSW/);
    expect(checkMultiQueryCompatibility({ multiQueryRewrites: 2 }, { hybridRetrievalEnabled: false, hnswEfSearch: 40 })).toBeUndefined();
  });
});

describe("buildSearchTuning", () => {
  it("passes adaptiveRouting, multi-query and rerank knobs from config through to SearchDeps", () => {
    const config = {
      ...loadSearchConfig(),
      adaptiveRouting: true,
      multiQueryRewrites: 2,
      multiQueryContinuationMax: 3,
      rerankTopN: 7,
    };
    expect(buildSearchTuning(config)).toMatchObject({
      adaptiveRouting: true,
      multiQueryRewrites: 2,
      multiQueryContinuationMax: 3,
      rerankTopN: 7,
    });
  });
});
