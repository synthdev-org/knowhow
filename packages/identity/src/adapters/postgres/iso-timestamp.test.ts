// Unit tests for toIso/toIsoOrNull (rule-testing rule 1 — new logic
// requires a unit test in the same change). Moved here from four
// byte-for-byte duplicate implementations across identity/'s Postgres
// adapters (code-review finding).

import { describe, expect, it } from "vitest";

import { toIso, toIsoOrNull } from "./iso-timestamp.js";

describe("toIso", () => {
  it("converts a Date to its ISO 8601 string", () => {
    const date = new Date("2026-01-01T00:00:00.000Z");
    expect(toIso(date)).toBe("2026-01-01T00:00:00.000Z");
  });

  it("passes an already-string value through unchanged", () => {
    expect(toIso("2026-01-01T00:00:00.000Z")).toBe("2026-01-01T00:00:00.000Z");
  });
});

describe("toIsoOrNull", () => {
  it("returns null for a null input, without calling toIso", () => {
    expect(toIsoOrNull(null)).toBeNull();
  });

  it("converts a Date to its ISO 8601 string", () => {
    const date = new Date("2026-01-01T00:00:00.000Z");
    expect(toIsoOrNull(date)).toBe("2026-01-01T00:00:00.000Z");
  });

  it("passes an already-string value through unchanged", () => {
    expect(toIsoOrNull("2026-01-01T00:00:00.000Z")).toBe("2026-01-01T00:00:00.000Z");
  });
});
