// Unit tests for `SYSTEM_RANDOM_SOURCE` (mirrors clock.test.ts's coverage of
// `SYSTEM_CLOCK` — the only place this package's one production
// `RandomSource` implementation itself gets covered; every other suite
// injects a fixed/controllable fake instead of relying on real entropy).

import { describe, expect, it } from "vitest";

import { SYSTEM_RANDOM_SOURCE } from "./random-source.js";

describe("SYSTEM_RANDOM_SOURCE — production RandomSource backed by node:crypto", () => {
  it("next() returns a number", () => {
    expect(typeof SYSTEM_RANDOM_SOURCE.next()).toBe("number");
  });

  it("next() stays within the [0, 1) contract across many calls", () => {
    for (let i = 0; i < 1000; i++) {
      const value = SYSTEM_RANDOM_SOURCE.next();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});
