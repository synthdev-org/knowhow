// Unit tests for deriveFactContext (plan-phase-2.md "Fact-context
// derivation": "inherited scopes/trust_tier/sensitivity, scope_source =
// 'inherited', asserted_at = source timestamp not now(), epistemic_status =
// 'stated', one row shape per chunk").

import { describe, expect, it } from "vitest";
import type { ContextDefaults } from "./dtos.js";
import { deriveFactContext } from "./fact-context.js";

describe("deriveFactContext", () => {
  const contextDefaults: ContextDefaults = {
    scopes: ["project:go", "project:justpark"],
    trustTier: 1,
    sensitivity: "internal",
  };

  it("inherits scopes/trustTier/sensitivity verbatim from ContextDefaults", () => {
    const result = deriveFactContext(contextDefaults, "2024-03-01T00:00:00Z");

    expect(result.scopes).toEqual(["project:go", "project:justpark"]);
    expect(result.trustTier).toBe(1);
    expect(result.sensitivity).toBe("internal");
  });

  it("sets scopeSource to 'inherited'", () => {
    const result = deriveFactContext(contextDefaults, "2024-03-01T00:00:00Z");
    expect(result.scopeSource).toBe("inherited");
  });

  it("sets epistemicStatus to 'stated'", () => {
    const result = deriveFactContext(contextDefaults, "2024-03-01T00:00:00Z");
    expect(result.epistemicStatus).toBe("stated");
  });

  it("uses the source document's assertedAt, not the current time", () => {
    const sourceTimestamp = "2019-06-15T08:00:00Z"; // deliberately far in the past
    const before = Date.now();

    const result = deriveFactContext(contextDefaults, sourceTimestamp);

    expect(result.assertedAt).toBe(sourceTimestamp);
    expect(new Date(result.assertedAt).getTime()).toBeLessThan(before);
  });

  it("does not mutate the input ContextDefaults' scopes array", () => {
    const original = [...contextDefaults.scopes];
    const result = deriveFactContext(contextDefaults, "2024-03-01T00:00:00Z");

    result.scopes.push("group:extra");

    expect(contextDefaults.scopes).toEqual(original);
  });

  it("produces exactly the FactContextWrite shape (one row per call)", () => {
    const result = deriveFactContext(contextDefaults, "2024-03-01T00:00:00Z");

    expect(result).toEqual({
      scopes: ["project:go", "project:justpark"],
      scopeSource: "inherited",
      assertedAt: "2024-03-01T00:00:00Z",
      trustTier: 1,
      sensitivity: "internal",
      epistemicStatus: "stated",
      components: [],
    });
  });

  // Decision D1 (2026-08-09): recurrence/recurrenceHint are LLM-extraction-
  // only fields, same treatment as effectiveFrom/effectiveUntil — the
  // chunk-level fallback carrier never sets either (spec-fact-context.md
  // axis 2). The equality assertion above already proves this by omission;
  // this test names the requirement explicitly.
  it("never sets recurrence or recurrenceHint (LLM-extraction-only fields)", () => {
    const result = deriveFactContext(contextDefaults, "2024-03-01T00:00:00Z");

    expect(result.recurrence).toBeUndefined();
    expect(result.recurrenceHint).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(result, "recurrence")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, "recurrenceHint")).toBe(false);
  });

  // Decision D2 (2026-08-09): components is LLM-extraction-only, same
  // "chunk fallback rows never carry them" treatment recurrence gets above —
  // but UNLIKE recurrence (nullable/optional), components is NOT-optional,
  // so the chunk-level row explicitly carries `[]`, never an absent field.
  it("sets components to [] (never undefined/absent) — LLM-extraction-only but NOT-optional", () => {
    const result = deriveFactContext(contextDefaults, "2024-03-01T00:00:00Z");

    expect(result.components).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call(result, "components")).toBe(true);
  });
});
