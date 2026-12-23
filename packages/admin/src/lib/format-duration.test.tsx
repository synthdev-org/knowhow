// Unit test for formatDuration (rule-testing rule 1). `.test.tsx` so packages/admin's vitest include picks it up.
import { describe, expect, it } from "vitest";

import { formatDuration } from "./format-duration.js";

describe("formatDuration", () => {
  it.each([
    [0, "0s"],
    [42, "42s"],
    [59.9, "59s"],
    [60, "1m 0s"],
    [185, "3m 5s"],
    [3599, "59m 59s"],
    [3600, "1h 0m"],
    [7440, "2h 4m"],
  ])("formats %s seconds as %s", (input, expected) => {
    expect(formatDuration(input)).toBe(expected);
  });

  it("clamps a negative duration (clock skew) to 0s", () => {
    expect(formatDuration(-5)).toBe("0s");
  });
});
