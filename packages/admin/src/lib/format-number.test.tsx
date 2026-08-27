// Unit test for the shared count formatter (rule-testing rule 1 — new
// logic requires a unit test in the same change). File is `.test.tsx` (not
// `.test.ts`) so packages/admin's own vitest config (`include:
// ["src/**/*.test.tsx"]`) picks it up, even though this file has no JSX.

import { describe, expect, it } from "vitest";

import { formatCount } from "./format-number.js";

describe("formatCount", () => {
  it("formats a small integer with no separators", () => {
    expect(formatCount(42)).toBe("42");
  });

  it("thousands-separates a large integer", () => {
    expect(formatCount(1234567)).toBe("1,234,567");
  });

  it("formats zero as a real amount", () => {
    expect(formatCount(0)).toBe("0");
  });
});
