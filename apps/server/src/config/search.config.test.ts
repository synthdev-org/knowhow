// Unit coverage for SEARCH_LOW_SCORE_FLOOR's parsing in the search/ config
// loader (docs/plans/plan-workstream-2.md Phase 5). Scoped to the floor knob:
// the loader's other knobs predate this phase and the shared validators they
// use are covered by parse-number's own tests. Mirrors
// reconciliation.config.test.ts's env-clearing style — the one variable under
// test is deleted before each case, so a value leaked from another test or
// the environment can never masquerade as a default.
import { afterEach, describe, expect, it } from "vitest";

import { loadSearchConfig } from "./search.config.js";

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
