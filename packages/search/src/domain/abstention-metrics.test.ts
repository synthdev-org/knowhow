import { describe, expect, it } from "vitest";

import { abstentionAtFloor, abstentionSweep } from "./abstention-metrics.js";

describe("abstentionAtFloor", () => {
  it("scores answerable recall and unanswerable abstain-rate on a tiny fixture", () => {
    // answerable: 0.6 and 0.5 clear a 0.45 floor, 0.3 does not; unanswerable: 0.2 abstains, 0.5 does not.
    expect(abstentionAtFloor([0.6, 0.5, 0.3], [0.2, 0.5], 0.45)).toEqual({ floor: 0.45, answerableRecall: 2 / 3, abstainRate: 0.5 });
  });

  it("treats a score exactly at the floor as evidence (not an abstention)", () => {
    expect(abstentionAtFloor([0.4], [0.4], 0.4)).toEqual({ floor: 0.4, answerableRecall: 1, abstainRate: 0 });
  });

  it("abstains on a missing or non-finite top score at every floor", () => {
    expect(abstentionAtFloor([undefined, Number.NaN], [undefined, Number.NaN], -1)).toEqual({ floor: -1, answerableRecall: 0, abstainRate: 1 });
  });

  it("scores an empty set 0, never NaN", () => {
    expect(abstentionAtFloor([], [], 0.5)).toEqual({ floor: 0.5, answerableRecall: 0, abstainRate: 0 });
  });

  it("rejects a non-finite floor", () => {
    expect(() => abstentionAtFloor([0.5], [0.5], Number.NaN)).toThrow(/finite/);
  });

  it("answerable recall never rises and abstain-rate never falls as the floor rises", () => {
    const rows = abstentionSweep([0.7, 0.55, 0.4, 0.3], [0.5, 0.35, 0.2, undefined], [0.2, 0.3, 0.4, 0.5, 0.6, 0.8]);
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i]!.answerableRecall).toBeLessThanOrEqual(rows[i - 1]!.answerableRecall);
      expect(rows[i]!.abstainRate).toBeGreaterThanOrEqual(rows[i - 1]!.abstainRate);
    }
  });
});
