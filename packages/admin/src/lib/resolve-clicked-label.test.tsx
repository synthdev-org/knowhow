// Unit test for the shared Recharts-click extraction (rule-testing rule 1 —
// new logic requires a unit test in the same change). File is `.test.tsx`
// (not `.test.ts`) so packages/admin's own vitest config (`include:
// ["src/**/*.test.tsx"]`) picks it up, even though this file has no JSX.

import { describe, expect, it } from "vitest";

import { resolveClickedLabel } from "./resolve-clicked-label.js";

describe("resolveClickedLabel", () => {
  it("returns the active label when it is a string", () => {
    expect(resolveClickedLabel({ activeLabel: "2026-08-01" })).toBe("2026-08-01");
  });

  it("returns undefined when activeLabel is absent", () => {
    expect(resolveClickedLabel({})).toBeUndefined();
  });

  it("returns undefined when chartState is null", () => {
    expect(resolveClickedLabel(null)).toBeUndefined();
  });

  it("returns undefined when activeLabel is not a string", () => {
    expect(resolveClickedLabel({ activeLabel: 42 })).toBeUndefined();
  });
});
