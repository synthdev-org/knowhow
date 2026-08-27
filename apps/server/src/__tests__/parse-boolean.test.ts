// Unit coverage for the shared "default ON unless explicitly disabled"
// env-var parser (docs/rules/rule-testing.md rule 1 — new logic, unit test
// in the same change), extracted from reconciliation.config.ts/
// search.config.ts's previously-duplicated identical helper.

import { describe, expect, it } from "vitest";

import { enabledUnlessLiterallyFalse } from "../config/parse-boolean.js";

describe("enabledUnlessLiterallyFalse", () => {
  it("stays enabled when the variable is unset", () => {
    expect(enabledUnlessLiterallyFalse(undefined)).toBe(true);
  });

  it("disables only on the literal string 'false'", () => {
    expect(enabledUnlessLiterallyFalse("false")).toBe(false);
  });

  it("stays enabled for a typo'd near-miss value", () => {
    expect(enabledUnlessLiterallyFalse("flase")).toBe(true);
  });

  it("stays enabled for the empty string", () => {
    expect(enabledUnlessLiterallyFalse("")).toBe(true);
  });

  it("stays enabled for the literal string 'true'", () => {
    expect(enabledUnlessLiterallyFalse("true")).toBe(true);
  });
});
