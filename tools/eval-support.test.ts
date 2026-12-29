// Unit coverage for tools/eval-support.ts's `enabledUnlessLiterallyFalse`
// helper (rule-testing.md rule 1 — no exception for a small function with a
// branch). Mirrors apps/server/src/config/reconciliation.config.test.ts's
// three-case shape for the same convention.
import { describe, expect, it } from "vitest";

import { enabledUnlessLiterallyFalse, parseMaxConcurrency } from "./eval-support.js";

describe("enabledUnlessLiterallyFalse", () => {
  it("disables only on the literal string 'false'", () => {
    expect(enabledUnlessLiterallyFalse("false")).toBe(false);
  });

  it("stays enabled when unset", () => {
    expect(enabledUnlessLiterallyFalse(undefined)).toBe(true);
  });

  it("stays enabled for a typo'd value instead of silently disabling", () => {
    expect(enabledUnlessLiterallyFalse("flase")).toBe(true);
  });
});

describe("parseMaxConcurrency", () => {
  it("leaves the adapter default when unset or empty", () => {
    expect(parseMaxConcurrency(undefined)).toBeUndefined();
    expect(parseMaxConcurrency("")).toBeUndefined();
  });

  it("parses a positive integer", () => {
    expect(parseMaxConcurrency("8")).toBe(8);
  });

  it.each(["0", "-1", "2.5", "abc", "08"])("rejects %s", (raw) => {
    expect(() => parseMaxConcurrency(raw)).toThrow(/positive integer/);
  });
});
