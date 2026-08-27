import { describe, expect, it } from "vitest";

import { chooseComponentCount } from "./component-count.js";

describe("chooseComponentCount", () => {
  it("returns 0 for an empty input", () => {
    expect(chooseComponentCount(0)).toBe(0);
  });

  it("returns 0 for a negative input", () => {
    expect(chooseComponentCount(-3)).toBe(0);
  });

  it("returns 0 for n=0 unconditionally, even with a degenerate targetClusterSize that would otherwise divide by zero", () => {
    // n<=0 must short-circuit before the raw = n / targetClusterSize division runs.
    // With targetClusterSize: 0 the post-guard arithmetic would compute
    // Math.round(0 / 0) = NaN and propagate NaN through the rest of the
    // formula instead of returning 0, so this pins the guard being load-bearing.
    expect(chooseComponentCount(0, { targetClusterSize: 0 })).toBe(0);
  });

  it("never returns fewer than minComponents when n allows it", () => {
    expect(chooseComponentCount(2)).toBe(2);
    expect(chooseComponentCount(3)).toBe(2);
  });

  it("never exceeds n", () => {
    expect(chooseComponentCount(1)).toBe(1);
    expect(chooseComponentCount(1, { minComponents: 5 })).toBe(1);
  });

  it("targets roughly one component per targetClusterSize members", () => {
    expect(chooseComponentCount(10, { targetClusterSize: 5 })).toBe(2);
    expect(chooseComponentCount(50, { targetClusterSize: 5 })).toBe(10);
    expect(chooseComponentCount(100, { targetClusterSize: 10 })).toBe(10);
  });

  it("respects a custom minComponents", () => {
    expect(chooseComponentCount(20, { targetClusterSize: 50, minComponents: 3 })).toBe(3);
  });

  it("respects a custom targetClusterSize", () => {
    expect(chooseComponentCount(20, { targetClusterSize: 4 })).toBe(5);
  });
});
