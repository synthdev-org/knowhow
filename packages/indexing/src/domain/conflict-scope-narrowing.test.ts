// Unit tests for validateScopeNarrowing (spec-reconciliation.md decision 4 —
// "Narrow-only, enforced in code"; acceptance criterion 5 — "A
// NarrowFactScope call that would widen ... is rejected").

import { describe, expect, it } from "vitest";

import { validateScopeNarrowing } from "./conflict-scope-narrowing.js";

describe("validateScopeNarrowing — rejects widening", () => {
  it("rejects newScopes containing an element not present in current scopes", () => {
    const result = validateScopeNarrowing(["global"], ["global", "project:foo"]);

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("project:foo") });
  });

  it("joins multiple widened scopes in the reason with a comma-space separator", () => {
    const result = validateScopeNarrowing(["global"], ["global", "project:a", "project:b"]);

    expect(result).toEqual({
      ok: false,
      reason:
        "newScopes must be a subset of the fact's current scopes — not present in current scopes: project:a, project:b",
    });
  });

  it("rejects newScopes that is entirely disjoint from current scopes", () => {
    const result = validateScopeNarrowing(["project:a"], ["project:b"]);

    expect(result.ok).toBe(false);
  });
});

describe("validateScopeNarrowing — rejects empty newScopes", () => {
  it("rejects an empty newScopes array, even though technically a subset of anything", () => {
    const result = validateScopeNarrowing(["global", "project:foo"], []);

    expect(result).toEqual({ ok: false, reason: "newScopes must not be empty" });
  });
});

describe("validateScopeNarrowing — accepts legal narrowing", () => {
  it("accepts a true subset of current scopes", () => {
    const result = validateScopeNarrowing(["global", "project:foo", "project:bar"], ["project:foo"]);

    expect(result).toEqual({ ok: true });
  });

  it("accepts newScopes identical to current scopes — a no-op narrowing is still legal", () => {
    const result = validateScopeNarrowing(["global", "project:foo"], ["global", "project:foo"]);

    expect(result).toEqual({ ok: true });
  });

  it("accepts newScopes in a different order from current scopes (order-independent subset check)", () => {
    const result = validateScopeNarrowing(["global", "project:foo", "project:bar"], ["project:bar", "global"]);

    expect(result).toEqual({ ok: true });
  });
});
