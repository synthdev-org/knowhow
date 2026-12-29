import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { gradeBeliefs, keyOf, parseArgs, titleOf, verdict, type RunMetrics } from "./agent-notes-belief-real.js";
import { applyBeliefs, summarize, type NoiseSet } from "./agent-notes-noise-check.js";

const set = JSON.parse(readFileSync(new URL("./fixtures/agent-notes-noise-set.json", import.meta.url), "utf8")) as NoiseSet;
const good = [
  { id: "b1", notes: ["retry-a", "retry-b", "retry-c"], body: "retries" },
  { id: "b2", notes: ["page-old", "page-new"], body: "default is now 50" },
];

describe("agent-notes-belief-real", () => {
  it("parses args and requires --out", () => {
    expect(parseArgs(["--", "--out", "d", "--runs", "2"])).toEqual({ k: 5, runs: 2, out: "d" });
    expect(() => parseArgs([])).toThrow("--out");
    expect(() => parseArgs(["--out", "d", "--k", "0"])).toThrow();
  });
  it("keys do not leak fixture ids; titles are 8 words", () => {
    expect(keyOf("retry-a")).toMatch(/^[0-9a-f]{10}$/);
    expect(titleOf("a b c d e f g h i j")).toBe("a b c d e f g h");
  });
  it("grades merges, false merges and conflict statements", () => {
    const g = gradeBeliefs(set, good);
    expect(g.falseMerges).toEqual([]);
    expect(g.dupClustersMerged).toBe(1);
    expect(g.conflicts).toEqual([{ pair: "page-old+page-new", merged: true, statesNewerValue: true }, { pair: "lock-old+lock-new", merged: false, statesNewerValue: false }]);
    expect(gradeBeliefs(set, [{ id: "x", notes: ["retry-a", "log-a"], body: "" }]).falseMerges).toEqual(["x"]);
    expect(gradeBeliefs(set, [{ id: "b", notes: ["page-old", "page-new"], body: "default is 20" }]).conflicts[0]!.statesNewerValue).toBe(false);
    expect(gradeBeliefs(set, [{ id: "p", notes: ["retry-a", "retry-b"], body: "" }]).dupClustersMerged).toBe(0);
  });
  it("collapsing with model groups changes the on-rates: no groups = no help, a false merge can cost recall", () => {
    const ranked = set.questions.map(() => ["retry-a", "retry-b", "retry-c", "page-old", "page-new"]);
    expect(summarize(set, ranked, 5, []).on.duplicateRate).toBeGreaterThan(0);
    expect(summarize(set, ranked, 5, []).on.conflictRate).toBe(1);
    expect(summarize(set, ranked, 5).on.duplicateRate).toBe(0);
    expect(applyBeliefs(["a", "b"], set, [{ id: "g", notes: ["a", "b"] }])).toEqual(["belief:g"]);
  });
  it("verdict: POSITIVE, NEGATIVE, INCONCLUSIVE", () => {
    const run = (over: Partial<RunMetrics> = {}): RunMetrics => ({
      llmErrors: 0, rejected: 0, grade: gradeBeliefs(set, good),
      noise: { k: 5, off: { duplicateRate: 0.15, conflictRate: 0.25, recallAtK: 1 }, on: { duplicateRate: 0, conflictRate: 0, recallAtK: 1 }, rankingAlreadyCollapsesDuplicates: false, justifiesBeliefs: true },
      ...over,
    });
    expect(verdict([run(), run()]).verdict).toBe("POSITIVE");
    expect(verdict([run(), run({ llmErrors: 1 })]).verdict).toBe("INCONCLUSIVE");
    const worse = run({ noise: { ...run().noise, on: { duplicateRate: 0.1, conflictRate: 0, recallAtK: 0.5 } } });
    expect(verdict([worse]).failed).toEqual(["run1: recall dropped", "run1: duplicate rate not halved"]);
    expect(verdict([run({ grade: gradeBeliefs(set, [{ id: "x", notes: ["retry-a", "log-a"], body: "" }]) })]).verdict).toBe("NEGATIVE");
  });
});
