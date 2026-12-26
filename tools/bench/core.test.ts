import { describe, expect, it } from "vitest";

import { aggregate, benchCleanupNote, parseBenchArgs, sampleItems, scoreQuery } from "./core.js";

describe("sampleItems", () => {
  const pool = Array.from({ length: 40 }, (_, i) => i);
  it("returns the same sample for the same seed", () => {
    expect(sampleItems(pool, 10, 7)).toEqual(sampleItems(pool, 10, 7));
  });
  it("returns a different sample for a different seed", () => {
    expect(sampleItems(pool, 10, 7)).not.toEqual(sampleItems(pool, 10, 8));
  });
  it("keeps original order and distinct items", () => {
    const s = sampleItems(pool, 10, 3);
    expect(new Set(s).size).toBe(10);
    expect(s).toEqual([...s].sort((a, b) => a - b));
  });
  it("fails loudly when asked for more than the pool", () => {
    expect(() => sampleItems(pool, 41, 1)).toThrow(/pool of 40/);
  });
});

describe("parseBenchArgs", () => {
  it("applies defaults", () => {
    expect(parseBenchArgs([])).toMatchObject({ adapter: "golden-set", seed: 1, ks: [1, 5, 10], limitQueries: 50, maxDocs: 2000, rerank: false });
  });
  it("parses every flag", () => {
    const a = parseBenchArgs(["--adapter", "longmemeval", "--data", "/x.json", "--seed", "42", "--k", "10,3", "--limit-questions", "5", "--max-docs", "9", "--json", "o.json", "--rerank"]);
    expect(a).toMatchObject({ adapter: "longmemeval", dataPath: "/x.json", seed: 42, ks: [3, 10], limitQueries: 5, maxDocs: 9, jsonPath: "o.json", rerank: true });
  });
  it.each([
    [["--bogus"]],
    [["--seed", "abc"]],
    [["--seed"]],
    [["--k", "0"]],
    [["--k", "5,5"]],
    [["--k", "51"]],
    [["--limit-questions", "0"]],
    [["--max-docs", "-1"]],
  ])("rejects %j", (argv) => {
    expect(() => parseBenchArgs(argv)).toThrow();
  });
});

describe("scoreQuery and aggregate", () => {
  it("computes hand-checked recall, nDCG and reciprocal rank", () => {
    const r = scoreQuery({ id: "q", relevant: ["b"] }, ["a", "b", "c"], [1, 2], 10, 100);
    expect(r.recall).toEqual({ "1": 0, "2": 1 });
    expect(r.reciprocalRank).toBe(0.5);
    expect(r.ndcg["2"]).toBeCloseTo(1 / Math.log2(3), 10);
  });
  it("scores a miss as zero", () => {
    const r = scoreQuery({ id: "q", relevant: ["z"] }, ["a"], [5], 1, 1);
    expect(r.recall["5"]).toBe(0);
    expect(r.reciprocalRank).toBe(0);
  });
  it("aggregates means, percentiles and token totals", () => {
    const rs = [
      scoreQuery({ id: "1", relevant: ["a"] }, ["a"], [1], 10, 100),
      scoreQuery({ id: "2", relevant: ["a"] }, ["b"], [1], 30, 300),
    ];
    const a = aggregate(rs, [1]);
    expect(a.recallAtK).toEqual({ "1": 0.5 });
    expect(a.mrr).toBe(0.5);
    expect(a.latencyMs).toEqual({ p50: 10, p95: 30 });
    expect(a.responseTokens).toEqual({ mean: 200, total: 400 });
  });
  it("refuses to aggregate zero queries", () => {
    expect(() => aggregate([], [1])).toThrow(/zero queries/);
  });
});

describe("benchCleanupNote", () => {
  it("names the left-behind tenant and tells the operator to reset the database", () => {
    const note = benchCleanupNote("bench-1-abc");
    expect(note).toContain("bench-1-abc");
    expect(note).toMatch(/reset/);
  });
});
