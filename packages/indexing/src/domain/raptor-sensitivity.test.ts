import { describe, expect, it } from "vitest";

import { EmptySensitivitySetError, maxSensitivity } from "./raptor-sensitivity.js";

describe("maxSensitivity", () => {
  it("returns the sole sensitivity for a single-member set", () => {
    expect(maxSensitivity(["internal"])).toBe("internal");
  });

  it("returns the most restrictive sensitivity among mostly-public members with one confidential outlier", () => {
    expect(maxSensitivity(["public", "public", "confidential", "public"])).toBe("confidential");
  });

  it("orders restricted above internal and public", () => {
    expect(maxSensitivity(["public", "internal", "restricted"])).toBe("restricted");
  });

  it("returns public when every member is public", () => {
    expect(maxSensitivity(["public", "public"])).toBe("public");
  });

  it("throws EmptySensitivitySetError for an empty set — never silently defaults", () => {
    expect(() => maxSensitivity([])).toThrow(EmptySensitivitySetError);
  });
});
