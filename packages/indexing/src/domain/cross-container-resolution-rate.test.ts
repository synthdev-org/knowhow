import { describe, expect, it } from "vitest";

import { crossContainerResolutionRate } from "./cross-container-resolution-rate.js";

describe("crossContainerResolutionRate", () => {
  it("matches a hand-computed expectation for a single run", () => {
    expect(crossContainerResolutionRate([{ crossContainerEdgesResolved: 3, crossContainerEdgesDropped: 1 }])).toBe(0.75);
  });

  it("sums resolved/dropped across every run before dividing, rather than averaging per-run rates", () => {
    const runs = [
      { crossContainerEdgesResolved: 1, crossContainerEdgesDropped: 0 }, // rate 1.0 alone
      { crossContainerEdgesResolved: 1, crossContainerEdgesDropped: 9 }, // rate 0.1 alone
    ];
    // Naive per-run average would be (1.0 + 0.1) / 2 = 0.55. The correct, weighted answer sums
    // first: resolved=2, dropped=9, total=11 -> 2/11.
    expect(crossContainerResolutionRate(runs)).toBeCloseTo(2 / 11);
  });

  it("returns 0, not NaN, for an empty run list", () => {
    expect(crossContainerResolutionRate([])).toBe(0);
  });

  it("returns 0, not NaN, when every run's resolved and dropped counts are both zero", () => {
    expect(
      crossContainerResolutionRate([
        { crossContainerEdgesResolved: 0, crossContainerEdgesDropped: 0 },
        { crossContainerEdgesResolved: 0, crossContainerEdgesDropped: 0 },
      ]),
    ).toBe(0);
  });

  it("a run with only dropped edges yields a rate of 0", () => {
    expect(crossContainerResolutionRate([{ crossContainerEdgesResolved: 0, crossContainerEdgesDropped: 5 }])).toBe(0);
  });

  it("a run with only resolved edges yields a rate of 1", () => {
    expect(crossContainerResolutionRate([{ crossContainerEdgesResolved: 5, crossContainerEdgesDropped: 0 }])).toBe(1);
  });
});
