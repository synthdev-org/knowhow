// Unit coverage for the pure helpers of tools/dense-arm-scale-check.ts; the
// measurement run itself is a manual artifact (plan-workstream-5.md Phase 1).
import { describe, expect, it } from "vitest";

import { ARM_CONCURRENCY } from "@knowhow/search";

import { parseScaleArgs, percentile, randomUnitVector, recallAtExactSize } from "./dense-arm-scale-check.js";

describe("parseScaleArgs", () => {
  it("defaults to 50k/200k/500k", () => {
    expect(parseScaleArgs([]).sizes).toEqual([50_000, 200_000, 500_000]);
  });

  it("defaults --arm-concurrency to production's ARM_CONCURRENCY and parses an override", () => {
    expect(parseScaleArgs([]).armConcurrency).toBe(ARM_CONCURRENCY);
    expect(parseScaleArgs(["--arm-concurrency", "4"]).armConcurrency).toBe(4);
    expect(() => parseScaleArgs(["--arm-concurrency", "0"])).toThrow(/positive integer/);
  });

  it("parses flags and skips a leading --", () => {
    expect(parseScaleArgs(["--", "--sizes", "10,20", "--reps", "3", "--queries", "2", "--json", "o.json"])).toEqual({
      sizes: [10, 20],
      reps: 3,
      queries: 2,
      efSearch: [],
      iterativeScan: [],
      armConcurrency: ARM_CONCURRENCY,
      jsonPath: "o.json",
    });
  });

  it("rejects non-ascending sizes, bad ints and unknown flags", () => {
    expect(() => parseScaleArgs(["--sizes", "20,10"])).toThrow(/ascending/);
    expect(() => parseScaleArgs(["--reps", "0"])).toThrow(/positive integer/);
    expect(() => parseScaleArgs(["--bogus"])).toThrow(/unknown argument/);
  });

  it("parses the sweep arms and rejects off / unknown modes", () => {
    const a = parseScaleArgs(["--ef-search", "40,100", "--iterative-scan", "relaxed_order,strict_order"]);
    expect(a.efSearch).toEqual([40, 100]);
    expect(a.iterativeScan).toEqual(["relaxed_order", "strict_order"]);
    expect(() => parseScaleArgs(["--iterative-scan", "off"])).toThrow(/relaxed_order/);
    expect(() => parseScaleArgs(["--ef-search", "0"])).toThrow(/positive integer/);
  });
});

describe("percentile", () => {
  it("uses nearest-rank on an unsorted sample", () => {
    const s = [5, 1, 4, 2, 3];
    expect(percentile(s, 50)).toBe(3);
    expect(percentile(s, 95)).toBe(5);
    expect(percentile(s, 100)).toBe(5);
  });

  it("throws on empty input and out-of-range p", () => {
    expect(() => percentile([], 50)).toThrow();
    expect(() => percentile([1], 0)).toThrow();
    expect(() => percentile([1], 101)).toThrow();
  });
});

describe("recallAtExactSize", () => {
  it("is the overlap fraction of the exact set", () => {
    expect(recallAtExactSize(["a", "b", "x", "y"], ["a", "b", "c", "d"])).toBe(0.5);
  });

  it("is 0 for an empty exact set and 0 for an empty ANN result", () => {
    expect(recallAtExactSize(["a"], [])).toBe(0);
    expect(recallAtExactSize([], ["a"])).toBe(0);
  });
});

describe("randomUnitVector", () => {
  it("has the requested length and unit norm", () => {
    const v = randomUnitVector(384);
    expect(v).toHaveLength(384);
    expect(Math.sqrt(v.reduce((s, x) => s + x * x, 0))).toBeCloseTo(1, 6);
  });
});
