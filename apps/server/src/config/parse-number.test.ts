import { describe, expect, it } from "vitest";

import { parseOptionalNonNegativeInteger } from "./parse-number.js";

describe("parseOptionalNonNegativeInteger", () => {
  it("returns undefined for unset and blank", () => {
    expect(parseOptionalNonNegativeInteger("X", undefined)).toBeUndefined();
    expect(parseOptionalNonNegativeInteger("X", "  ")).toBeUndefined();
  });
  it("accepts 0 and positive integers", () => {
    expect(parseOptionalNonNegativeInteger("X", "0")).toBe(0);
    expect(parseOptionalNonNegativeInteger("X", "3")).toBe(3);
  });
  it.each(["-1", "1.5", "x"])("rejects %s naming the variable", (raw) => {
    expect(() => parseOptionalNonNegativeInteger("X", raw)).toThrow(/^X must be/);
  });
});
