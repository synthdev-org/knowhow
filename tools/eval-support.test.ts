// Unit coverage for tools/eval-support.ts's `enabledUnlessLiterallyFalse`
// helper (rule-testing.md rule 1 — no exception for a small function with a
// branch). Mirrors apps/server/src/config/reconciliation.config.test.ts's
// three-case shape for the same convention.
import { describe, expect, it } from "vitest";

import { enabledUnlessLiterallyFalse } from "./eval-support.js";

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
