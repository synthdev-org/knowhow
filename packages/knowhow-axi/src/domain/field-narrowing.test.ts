// Unit coverage for narrowFactContext (docs/plans/plan-deliver-axi-cli.md
// Phase 2; docs/specs/spec-knowhow-axi.md R2.1) — the direct proof of Goal
// G2: both an already-compact and an already-full `fact_context` from the
// wire narrow to the identical 4-field shape.
import { describe, expect, it } from "vitest";

import { MalformedFactContextError, narrowFactContext, renderFactContextField } from "./field-narrowing.js";

const COMPACT_WIRE_FACT_CONTEXT = {
  trust_tier: 2,
  sensitivity: "internal",
  epistemic_status: "stated",
  scopes: ["global", "eu"],
};

const FULL_WIRE_FACT_CONTEXT = {
  scopes: ["global", "eu"],
  asserted_at: "2026-08-17T00:00:00.000Z",
  effective_from: null,
  effective_until: null,
  recurrence: null,
  epistemic_status: "stated",
  trust_tier: 2,
  sensitivity: "internal",
  environment: null,
  region: null,
  components: [],
};

describe("narrowFactContext", () => {
  it("extracts exactly the 4 compact fields from an already-compact wire fact_context", () => {
    expect(narrowFactContext(COMPACT_WIRE_FACT_CONTEXT)).toEqual({
      trust_tier: 2,
      sensitivity: "internal",
      epistemic_status: "stated",
      scopes: ["global", "eu"],
    });
  });

  it("extracts the same 4 fields from an already-full wire fact_context, dropping the rest", () => {
    const result = narrowFactContext(FULL_WIRE_FACT_CONTEXT);
    expect(result).toEqual({
      trust_tier: 2,
      sensitivity: "internal",
      epistemic_status: "stated",
      scopes: ["global", "eu"],
    });
    expect(Object.keys(result)).toEqual(["trust_tier", "sensitivity", "epistemic_status", "scopes"]);
  });

  it("produces byte-identical output for compact and full inputs describing the same fact", () => {
    expect(narrowFactContext(COMPACT_WIRE_FACT_CONTEXT)).toEqual(narrowFactContext(FULL_WIRE_FACT_CONTEXT));
  });

  it.each([
    ["trust_tier", { ...COMPACT_WIRE_FACT_CONTEXT, trust_tier: undefined }],
    ["trust_tier", { ...COMPACT_WIRE_FACT_CONTEXT, trust_tier: 4 }],
    ["sensitivity", { ...COMPACT_WIRE_FACT_CONTEXT, sensitivity: "top-secret" }],
    ["epistemic_status", { ...COMPACT_WIRE_FACT_CONTEXT, epistemic_status: undefined }],
    ["scopes", { ...COMPACT_WIRE_FACT_CONTEXT, scopes: "global" }],
    ["scopes", { ...COMPACT_WIRE_FACT_CONTEXT, scopes: [1, 2] }],
  ])("throws MalformedFactContextError instead of silently producing a corrupted %s, for %p", (field, malformed) => {
    expect(() => narrowFactContext(malformed)).toThrow(MalformedFactContextError);
    expect(() => narrowFactContext(malformed)).toThrow(new RegExp(field));
  });
});

describe("renderFactContextField", () => {
  it("passes null through untouched instead of narrowing it", () => {
    expect(renderFactContextField(null, {})).toBeNull();
  });

  it("passes undefined through as null instead of narrowing it", () => {
    expect(renderFactContextField(undefined, {})).toBeNull();
  });

  it("narrows a real fact_context by default", () => {
    expect(renderFactContextField(FULL_WIRE_FACT_CONTEXT, {})).toEqual({
      trust_tier: 2,
      sensitivity: "internal",
      epistemic_status: "stated",
      scopes: ["global", "eu"],
    });
  });

  it("--full-context restores the full shape untouched instead of narrowing", () => {
    expect(renderFactContextField(FULL_WIRE_FACT_CONTEXT, { fullContext: true })).toBe(FULL_WIRE_FACT_CONTEXT);
  });

  it("--full-context on a null fact_context still returns null, not the full-shape passthrough", () => {
    expect(renderFactContextField(null, { fullContext: true })).toBeNull();
  });
});
