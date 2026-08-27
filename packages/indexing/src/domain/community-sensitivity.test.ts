import { describe, expect, it } from "vitest";

import { communityMaxSensitivity } from "./community-sensitivity.js";

describe("communityMaxSensitivity", () => {
  it("returns the single sensitivity when there is only one", () => {
    expect(communityMaxSensitivity(["internal"])).toBe("internal");
  });

  it("returns the most restrictive among several link sensitivities", () => {
    expect(communityMaxSensitivity(["public", "confidential", "internal"])).toBe("confidential");
  });

  it("public members alone stay public (no over-restriction)", () => {
    expect(communityMaxSensitivity(["public", "public"])).toBe("public");
  });

  it("falls back to the most restrictive value ('confidential') when there are no associated links", () => {
    expect(communityMaxSensitivity([])).toBe("confidential");
  });
});
