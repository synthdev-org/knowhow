// Unit tests for the shared day-key arithmetic (rule-testing rule 1 —
// extracted from LlmUsageScreen.tsx/needs-attention.ts, code-review
// finding). File is `.test.tsx` (not `.test.ts`) so packages/admin's own
// vitest config (`include: ["src/**/*.test.tsx"]`) picks it up, even though
// this file has no JSX.

import { describe, expect, it } from "vitest";

import { addDays, dayKeyToMs, enumerateDays, msToDayKey } from "./day-key.js";

describe("dayKeyToMs / msToDayKey", () => {
  it("round-trips a day key through UTC epoch ms", () => {
    const ms = dayKeyToMs("2026-03-05");
    expect(msToDayKey(ms)).toBe("2026-03-05");
  });

  it("treats the day key as UTC midnight, not local time", () => {
    expect(dayKeyToMs("2026-01-01")).toBe(Date.UTC(2026, 0, 1));
  });
});

describe("addDays", () => {
  it("adds a positive number of days, rolling over a month boundary", () => {
    expect(addDays("2026-01-31", 1)).toBe("2026-02-01");
  });

  it("subtracts days with a negative delta, rolling back a year boundary", () => {
    expect(addDays("2026-01-01", -1)).toBe("2025-12-31");
  });

  it("returns the same day key for a zero delta", () => {
    expect(addDays("2026-06-15", 0)).toBe("2026-06-15");
  });
});

describe("enumerateDays", () => {
  it("returns every day in [from, toExclusive)", () => {
    expect(enumerateDays("2026-03-01", "2026-03-04")).toEqual(["2026-03-01", "2026-03-02", "2026-03-03"]);
  });

  it("returns an empty array when from equals toExclusive", () => {
    expect(enumerateDays("2026-03-01", "2026-03-01")).toEqual([]);
  });
});
