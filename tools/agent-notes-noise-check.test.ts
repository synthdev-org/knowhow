import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { applyBeliefs, checkFixture, conflictRate, duplicateRate, hashVector, parseArgs, recallAtK, summarize, type NoiseSet } from "./agent-notes-noise-check.js";

const set = JSON.parse(readFileSync(new URL("./fixtures/agent-notes-noise-set.json", import.meta.url), "utf8")) as NoiseSet;

describe("agent-notes-noise-check", () => {
  it("parses args", () => {
    expect(parseArgs([])).toEqual({ k: 5 });
    expect(parseArgs(["--", "--k", "3"])).toEqual({ k: 3 });
    expect(() => parseArgs(["--k", "0"])).toThrow();
    expect(() => parseArgs(["--x", "1"])).toThrow();
  });
  it("duplicate rate counts repeats of a cluster already shown", () => {
    const c = new Map([["a", "x"], ["b", "x"], ["c", "x"], ["d", "y"]]);
    expect(duplicateRate([["a", "b", "d", "c"]], c)).toBe(0.5);
    expect(duplicateRate([["a", "d"], ["a", "b"]], c)).toBe(0.25);
    expect(duplicateRate([], c)).toBe(0);
  });
  it("conflict rate counts questions holding both sides", () => {
    expect(conflictRate([["a", "b"], ["a", "c"]], [["a", "b"]])).toBe(0.5);
  });
  it("recall at k only looks at the first k", () => {
    expect(recallAtK([["x", "y"], ["y", "x"]], [["x"], ["x"]], 1)).toBe(0.5);
  });
  it("beliefs collapse clusters and pairs", () => {
    expect(applyBeliefs(["retry-a", "log-a", "retry-b", "page-old", "page-new"], set)).toEqual(["belief:retry", "log-a", "belief:page-old+page-new"]);
  });
  it("summarize reports noise off and zero on", () => {
    const r = summarize(set, set.questions.map(() => ["retry-a", "retry-b", "page-old", "page-new"]), 4);
    expect(r.off.duplicateRate).toBeGreaterThan(0);
    expect(r.off.conflictRate).toBe(1);
    expect(r.rankingAlreadyCollapsesDuplicates).toBe(false);
    expect(r.justifiesBeliefs).toBe(true);
  });
  it("hashVector is deterministic and unit length", () => {
    const v = hashVector("Retry the call");
    expect(v).toEqual(hashVector("retry the call"));
    expect(Math.hypot(...v)).toBeCloseTo(1);
  });
  it("fixture is intact: every answer, cluster and conflict note exists", () => {
    expect(checkFixture(set)).toEqual([]);
    expect(checkFixture({ ...set, questions: [{ q: "q", answer: ["nope"] }] })).not.toEqual([]);
  });
});
