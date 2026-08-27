import { describe, expect, it } from "vitest";

import { renderFactContext } from "./fact-context.js";

const sampleFactContext = {
  scopes: ["global"],
  assertedAt: "2026-01-01T00:00:00.000Z",
  effectiveFrom: null,
  effectiveUntil: null,
  recurrence: null,
  epistemicStatus: "stated" as const,
  trustTier: 1 as const,
  sensitivity: "internal" as const,
  environment: null,
  region: null,
  components: [] as string[],
};

describe("renderFactContext", () => {
  it("returns null verbatim for a null factContext", () => {
    expect(renderFactContext(null)).toBeNull();
  });

  it("maps every field to its snake_case wire name", () => {
    expect(renderFactContext(sampleFactContext)).toEqual({
      scopes: ["global"],
      asserted_at: "2026-01-01T00:00:00.000Z",
      effective_from: null,
      effective_until: null,
      recurrence: null,
      epistemic_status: "stated",
      trust_tier: 1,
      sensitivity: "internal",
      environment: null,
      region: null,
      components: [],
    });
  });

  // Decision D1 (2026-08-09): a recurring fact's effective_from/until are
  // its ANCHOR window, not the one period it's ever valid — the calling
  // agent needs `recurrence` surfaced to interpret those dates correctly.
  it("surfaces a non-null recurrence value verbatim", () => {
    const recurring = {
      ...sampleFactContext,
      effectiveFrom: "2026-12-01T00:00:00.000Z",
      effectiveUntil: "2026-12-26T00:00:00.000Z",
      recurrence: "annual" as const,
    };

    expect(renderFactContext(recurring)).toMatchObject({
      effective_from: "2026-12-01T00:00:00.000Z",
      effective_until: "2026-12-26T00:00:00.000Z",
      recurrence: "annual",
    });
  });

  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md, WP4).
  it("surfaces components verbatim", () => {
    const withComponents = { ...sampleFactContext, components: ["billing", "auth"] };

    expect(renderFactContext(withComponents)).toMatchObject({ components: ["billing", "auth"] });
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 2 (spec-axi.md R2.1) —
  // `compact`'s new, optional second param (default `false`).
  describe("compact param (Phase 2)", () => {
    it("returns the unchanged full 11-field shape when compact is omitted (every pre-Phase-2 call site stays byte-identical)", () => {
      expect(renderFactContext(sampleFactContext)).toEqual({
        scopes: ["global"],
        asserted_at: "2026-01-01T00:00:00.000Z",
        effective_from: null,
        effective_until: null,
        recurrence: null,
        epistemic_status: "stated",
        trust_tier: 1,
        sensitivity: "internal",
        environment: null,
        region: null,
        components: [],
      });
    });

    it("returns the full 11-field shape when compact is explicitly false", () => {
      expect(renderFactContext(sampleFactContext, false)).toEqual({
        scopes: ["global"],
        asserted_at: "2026-01-01T00:00:00.000Z",
        effective_from: null,
        effective_until: null,
        recurrence: null,
        epistemic_status: "stated",
        trust_tier: 1,
        sensitivity: "internal",
        environment: null,
        region: null,
        components: [],
      });
    });

    it("returns exactly the 4-field compact shape (trust_tier, sensitivity, epistemic_status, scopes) when compact is true", () => {
      expect(renderFactContext(sampleFactContext, true)).toEqual({
        trust_tier: 1,
        sensitivity: "internal",
        epistemic_status: "stated",
        scopes: ["global"],
      });
    });

    it("returns null verbatim for a null factContext even when compact is true", () => {
      expect(renderFactContext(null, true)).toBeNull();
    });
  });
});
