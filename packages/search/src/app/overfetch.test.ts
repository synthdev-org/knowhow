import { describe, expect, it } from "vitest";
import { computeOverfetchLimit, SEARCH_OVERFETCH_CAP, SEARCH_OVERFETCH_FACTOR, SEARCH_OVERFETCH_FLOOR } from "./overfetch.js";

describe("computeOverfetchLimit", () => {
  it("multiplies limit by the factor when the result is within [floor, cap]", () => {
    expect(computeOverfetchLimit(20)).toBe(20 * SEARCH_OVERFETCH_FACTOR);
  });

  it("clamps to the floor for a small limit whose product would fall below it", () => {
    expect(computeOverfetchLimit(1)).toBe(SEARCH_OVERFETCH_FLOOR);
  });

  it("clamps to the cap for a large limit whose product would exceed it", () => {
    expect(computeOverfetchLimit(1000)).toBe(SEARCH_OVERFETCH_CAP);
  });

  it("honors custom factor/floor/cap overrides", () => {
    expect(computeOverfetchLimit(10, 2, 5, 100)).toBe(20);
    expect(computeOverfetchLimit(1, 2, 30, 100)).toBe(30);
    expect(computeOverfetchLimit(1000, 2, 5, 100)).toBe(100);
  });
});
