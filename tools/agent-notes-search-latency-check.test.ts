import { describe, expect, it } from "vitest";

import { parseArgs, percentile } from "./agent-notes-search-latency-check.js";

describe("agent-notes-search-latency-check helpers", () => {
  it("defaults to 5,000 notes", () => expect(parseArgs([])).toEqual({ notes: 5000, reps: 50 }));
  it("parses flags and skips a leading --", () => expect(parseArgs(["--", "--notes", "20", "--reps", "3"])).toEqual({ notes: 20, reps: 3 }));
  it("rejects unknown flags and non-positive numbers", () => {
    expect(() => parseArgs(["--x", "1"])).toThrow();
    expect(() => parseArgs(["--notes", "0"])).toThrow();
  });
  it("nearest-rank percentile", () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4], 95)).toBe(4);
    expect(() => percentile([], 50)).toThrow();
  });
});
