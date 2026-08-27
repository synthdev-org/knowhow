// Unit test for the shared USD formatter (rule-testing rule 1 — new logic
// requires a unit test in the same change). File is `.test.tsx` (not
// `.test.ts`) so packages/admin's own vitest config (`include:
// ["src/**/*.test.tsx"]`) picks it up, even though this file has no JSX.

import { describe, expect, it } from "vitest";

import { formatUsd } from "./format-currency.js";

describe("formatUsd", () => {
  it("formats a positive value with two decimal places", () => {
    expect(formatUsd(12.5)).toBe("$12.50");
  });

  it("formats a value needing more than two decimal places, up to four", () => {
    expect(formatUsd(0.1234)).toBe("$0.1234");
  });

  it("formats zero as a real amount, not the null placeholder", () => {
    expect(formatUsd(0)).toBe("$0.00");
  });

  it("renders an em dash for null (no cost data)", () => {
    expect(formatUsd(null)).toBe("—");
  });
});
