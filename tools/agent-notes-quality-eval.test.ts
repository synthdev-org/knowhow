import { describe, expect, it } from "vitest";

import { latencySummary, parseArgs, tenantCost } from "./agent-notes-quality-eval.js";

describe("agent-notes-quality-eval helpers", () => {
  it("parses args with defaults and a leading --", () => {
    expect(parseArgs([])).toEqual({ k: 5, writes: 20 });
    expect(parseArgs(["--", "--k", "3", "--writes", "4"])).toEqual({ k: 3, writes: 4 });
    expect(() => parseArgs(["--k", "0"])).toThrow();
    expect(() => parseArgs(["--x", "1"])).toThrow();
  });
  it("summarises latency samples", () => {
    expect(latencySummary([5, 1, 3, 2, 4])).toEqual({ n: 5, p50Ms: 3, p95Ms: 5, maxMs: 5 });
    expect(() => latencySummary([])).toThrow();
  });
  it("sums only observation call sites and flags unpriced rows", () => {
    const row = (groupKey: string, costUsd: number | null) => ({ groupKey, callCount: 1, inputTokens: 1000, outputTokens: 500, costUsd, errorCount: 0 });
    const priced = tenantCost([row("observations_grouping", 2), row("layer5_hyde", 9)]);
    expect(priced).toMatchObject({ spendUsd: 2, unpriced: false, callCount: 1 });
    expect(tenantCost([row("observations_belief", null)])).toMatchObject({ spendUsd: 0, unpriced: true });
  });
});
