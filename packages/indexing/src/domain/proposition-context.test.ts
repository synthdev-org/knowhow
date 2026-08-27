// Unit tests for derivePropositionFactContext/narrowSensitivity
// (plan-phase-5.md "Layer 2 — Propositions" testing requirements: "the
// narrow-only sensitivity rule... scope precedence... context initialization
// from the chunk row").

import { describe, expect, it } from "vitest";

import type { FactContextWrite } from "./dtos.js";
import { derivePropositionFactContext, narrowSensitivity, type PropositionContextOverlay } from "./proposition-context.js";

const CHUNK_FACT_CONTEXT: FactContextWrite = {
  scopes: ["global"],
  scopeSource: "inherited",
  assertedAt: "2026-01-01T00:00:00Z",
  trustTier: 2,
  sensitivity: "internal",
  epistemicStatus: "stated",
  components: [],
};

describe("narrowSensitivity", () => {
  it("narrows to the more restrictive extracted value", () => {
    expect(narrowSensitivity("internal", "restricted")).toBe("restricted");
  });

  it("keeps the inherited value when the extracted value is LESS restrictive (never widens)", () => {
    // A source document marked 'restricted' whose proposition text implies
    // 'public' must still produce a 'restricted' fact_context row
    // (spec-fact-context.md axis 6 — mandatory case).
    expect(narrowSensitivity("restricted", "public")).toBe("restricted");
  });

  it("returns the inherited value unchanged when extraction emitted no sensitivity signal", () => {
    expect(narrowSensitivity("confidential", undefined)).toBe("confidential");
  });

  it("is a no-op when the extracted value equals the inherited value", () => {
    expect(narrowSensitivity("internal", "internal")).toBe("internal");
  });

  it("narrows from public all the way to confidential", () => {
    expect(narrowSensitivity("public", "confidential")).toBe("confidential");
  });
});

describe("derivePropositionFactContext — scope precedence", () => {
  it("inherits the chunk's scopes and scopeSource='inherited' when the extraction omits scopes", () => {
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated" };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(result.scopes).toEqual(["global"]);
    expect(result.scopeSource).toBe("inherited");
  });

  it("REPLACES the inherited scopes entirely (never merges) when the extraction gives an explicit override", () => {
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated", scopes: ["project:mobile"] };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(result.scopes).toEqual(["project:mobile"]);
    expect(result.scopeSource).toBe("explicit");
  });

  it("does not mutate the chunk's own scopes array", () => {
    const chunkFactContext: FactContextWrite = { ...CHUNK_FACT_CONTEXT, scopes: ["global"] };
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated" };

    const result = derivePropositionFactContext(chunkFactContext, overlay);
    result.scopes.push("mutated");

    expect(chunkFactContext.scopes).toEqual(["global"]);
  });
});

describe("derivePropositionFactContext — context initialization from the chunk row", () => {
  it("inherits assertedAt and trustTier verbatim, never overlaid by extraction", () => {
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated" };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(result.assertedAt).toBe("2026-01-01T00:00:00Z");
    expect(result.trustTier).toBe(2);
  });

  it("always uses the extraction's epistemicStatus (required field, no chunk-level fallback)", () => {
    const overlay: PropositionContextOverlay = { epistemicStatus: "decided" };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(result.epistemicStatus).toBe("decided");
  });

  it("applies narrow-only sensitivity using the chunk's inherited value as the floor", () => {
    const restrictedChunk: FactContextWrite = { ...CHUNK_FACT_CONTEXT, sensitivity: "restricted" };
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated", sensitivity: "public" };

    const result = derivePropositionFactContext(restrictedChunk, overlay);

    expect(result.sensitivity).toBe("restricted");
  });

  it("overlays effectiveFrom/effectiveUntil/environment/region from the extraction when present", () => {
    const overlay: PropositionContextOverlay = {
      epistemicStatus: "stated",
      effectiveFrom: "2026-02-01T00:00:00Z",
      effectiveUntil: "2026-03-01T00:00:00Z",
      environment: "production",
      region: "uk",
    };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(result.effectiveFrom).toBe("2026-02-01T00:00:00Z");
    expect(result.effectiveUntil).toBe("2026-03-01T00:00:00Z");
    expect(result.environment).toBe("production");
    expect(result.region).toBe("uk");
  });

  it("leaves effectiveFrom/effectiveUntil/environment/region undefined when neither the chunk nor the extraction sets them", () => {
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated" };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(result.effectiveFrom).toBeUndefined();
    expect(result.effectiveUntil).toBeUndefined();
    expect(result.environment).toBeUndefined();
    expect(result.region).toBeUndefined();
  });

  it("omits effectiveFrom/effectiveUntil/environment/region as keys entirely (not just undefined values) when unset, matching the doc'd output shape for JSON serialization", () => {
    // Distinguishes "key absent" from "key present with value undefined": the
    // latter would still survive `toBeUndefined()` assertions above but would
    // NOT survive JSON.stringify (which drops undefined-valued keys) the same
    // way a truly-absent key does. Exact output shape matters here because
    // this DTO is persisted, not just held in memory.
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated" };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(Object.prototype.hasOwnProperty.call(result, "effectiveFrom")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, "effectiveUntil")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, "environment")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, "region")).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/effectiveFrom|effectiveUntil|environment|region/);
  });

  it("falls back to the chunk's own effectiveFrom/environment when the extraction omits them", () => {
    const chunkWithWindow: FactContextWrite = {
      ...CHUNK_FACT_CONTEXT,
      effectiveFrom: "2025-01-01T00:00:00Z",
      environment: "staging",
    };
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated" };

    const result = derivePropositionFactContext(chunkWithWindow, overlay);

    expect(result.effectiveFrom).toBe("2025-01-01T00:00:00Z");
    expect(result.environment).toBe("staging");
  });
});

describe("derivePropositionFactContext — recurrence/recurrenceHint cascade (Decision D1)", () => {
  it("threads recurrence + its anchor window from the extraction overlay", () => {
    const overlay: PropositionContextOverlay = {
      epistemicStatus: "stated",
      effectiveFrom: "2026-12-01T00:00:00Z",
      effectiveUntil: "2026-12-26T00:00:00Z",
      recurrence: "annual",
    };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(result.recurrence).toBe("annual");
  });

  it("threads recurrenceHint from the extraction overlay", () => {
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated", recurrenceHint: "every December" };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(result.recurrenceHint).toBe("every December");
  });

  it("leaves recurrence/recurrenceHint unset (key absent) when neither the chunk nor the extraction sets them — chunk-level rows never carry them (spec-fact-context.md axis 2)", () => {
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated" };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(result.recurrence).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(result, "recurrence")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, "recurrenceHint")).toBe(false);
  });
});

describe("derivePropositionFactContext — components cascade (Decision D2)", () => {
  it("threads components from the extraction overlay", () => {
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated", components: ["billing", "auth"] };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(result.components).toEqual(["billing", "auth"]);
  });

  it("falls back to the chunk's own components when the extraction omits them", () => {
    const chunkWithComponents: FactContextWrite = { ...CHUNK_FACT_CONTEXT, components: ["pricing-engine"] };
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated" };

    const result = derivePropositionFactContext(chunkWithComponents, overlay);

    expect(result.components).toEqual(["pricing-engine"]);
  });

  it("is [] (a real empty array, never undefined) when neither the chunk nor the extraction sets components — UNLIKE recurrence/environment/region, components is NOT-optional", () => {
    const overlay: PropositionContextOverlay = { epistemicStatus: "stated" };

    const result = derivePropositionFactContext(CHUNK_FACT_CONTEXT, overlay);

    expect(result.components).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call(result, "components")).toBe(true);
  });
});
