// Unit tests for the reconciliation/domain defense-in-depth re-validation of
// a ConflictJudgment (spec-reconciliation.md decision 3). Covers each
// disposition's valid/invalid shape, plus pair-membership validation for
// every fact id a judgment names back (supersedingId, scopeNarrowing[].factId).

import { describe, expect, it } from "vitest";

import { validateJudgment } from "./judgment-validation.js";

const PAIR = ["fact-1", "fact-2"];

describe("validateJudgment — malformed top-level shape", () => {
  it("rejects null", () => {
    const result = validateJudgment(null, PAIR);
    expect(result.valid).toBe(false);
  });

  it("rejects a non-object with the exact 'not an object' reason", () => {
    const result = validateJudgment("not an object", PAIR);
    expect(result).toEqual({ valid: false, reason: "judgment is not an object" });
  });

  it("rejects an unknown disposition value, naming the offending value in the reason", () => {
    const result = validateJudgment({ disposition: "ignore", reasoning: "x" }, PAIR);
    expect(result).toEqual({
      valid: false,
      reason: 'disposition must be one of "supersede", "split_scope", or "unresolved" (got "ignore")',
    });
  });

  it("rejects a missing/empty reasoning with the exact reason", () => {
    const result = validateJudgment({ disposition: "unresolved", reasoning: "" }, PAIR);
    expect(result).toEqual({ valid: false, reason: "reasoning must be a non-empty string" });
  });
});

describe("validateJudgment — supersede", () => {
  it("accepts a valid supersede judgment naming a fact in the pair", () => {
    const result = validateJudgment(
      {
        disposition: "supersede",
        supersedingId: "fact-1",
        reasoning: "fact-1 is the current policy",
      },
      PAIR,
    );

    expect(result).toEqual({
      valid: true,
      judgment: { disposition: "supersede", supersedingId: "fact-1", reasoning: "fact-1 is the current policy" },
    });
  });

  it("rejects a supersede judgment missing supersedingId, with the exact reason", () => {
    const result = validateJudgment({ disposition: "supersede", reasoning: "x" }, PAIR);
    expect(result).toEqual({
      valid: false,
      reason: 'supersedingId must be a non-empty string when disposition is "supersede"',
    });
  });

  it("rejects a supersede judgment with an empty-string supersedingId", () => {
    const result = validateJudgment({ disposition: "supersede", supersedingId: "  ", reasoning: "x" }, PAIR);
    expect(result.valid).toBe(false);
  });

  it("rejects a supersedingId that names neither fact of the judged pair (hallucinated/unrelated id)", () => {
    const result = validateJudgment(
      { disposition: "supersede", supersedingId: "fact-from-a-different-pair", reasoning: "x" },
      PAIR,
    );
    expect(result).toEqual({
      valid: false,
      reason: 'supersedingId must be one of the judged pair\'s fact ids (got "fact-from-a-different-pair")',
    });
  });
});

describe("validateJudgment — split_scope", () => {
  it("accepts a valid split_scope judgment naming a fact in the pair", () => {
    const result = validateJudgment(
      {
        disposition: "split_scope",
        scopeNarrowing: [{ factId: "fact-1", newScopes: ["region:eu"] }],
        reasoning: "true in different regions",
      },
      PAIR,
    );

    expect(result.valid).toBe(true);
  });

  it("rejects a split_scope judgment with an empty scopeNarrowing array, with the exact reason", () => {
    const result = validateJudgment({ disposition: "split_scope", scopeNarrowing: [], reasoning: "x" }, PAIR);
    expect(result).toEqual({
      valid: false,
      reason: 'scopeNarrowing must be a non-empty array when disposition is "split_scope"',
    });
  });

  it("rejects a split_scope judgment missing scopeNarrowing entirely", () => {
    const result = validateJudgment({ disposition: "split_scope", reasoning: "x" }, PAIR);
    expect(result.valid).toBe(false);
  });

  it("rejects a null scopeNarrowing entry, with the exact per-index reason", () => {
    const result = validateJudgment(
      {
        disposition: "split_scope",
        scopeNarrowing: [null],
        reasoning: "x",
      },
      PAIR,
    );
    expect(result).toEqual({ valid: false, reason: "scopeNarrowing[0] must be an object" });
  });

  it("rejects a non-object, non-null scopeNarrowing entry, with the exact per-index reason", () => {
    const result = validateJudgment(
      {
        disposition: "split_scope",
        scopeNarrowing: [42],
        reasoning: "x",
      },
      PAIR,
    );
    expect(result).toEqual({ valid: false, reason: "scopeNarrowing[0] must be an object" });
  });

  it("rejects a scopeNarrowing entry missing factId, with the exact per-index reason", () => {
    const result = validateJudgment(
      {
        disposition: "split_scope",
        scopeNarrowing: [{ newScopes: ["region:eu"] }],
        reasoning: "x",
      },
      PAIR,
    );
    expect(result).toEqual({ valid: false, reason: "scopeNarrowing[0].factId must be a non-empty string" });
  });

  it("rejects a scopeNarrowing entry whose factId names neither fact of the judged pair", () => {
    const result = validateJudgment(
      {
        disposition: "split_scope",
        scopeNarrowing: [{ factId: "fact-from-a-different-pair", newScopes: ["region:eu"] }],
        reasoning: "x",
      },
      PAIR,
    );
    expect(result).toEqual({
      valid: false,
      reason:
        'scopeNarrowing[0].factId must be one of the judged pair\'s fact ids (got "fact-from-a-different-pair")',
    });
  });

  it("rejects a scopeNarrowing entry whose newScopes is not an array of strings", () => {
    const result = validateJudgment(
      {
        disposition: "split_scope",
        scopeNarrowing: [{ factId: "fact-1", newScopes: [1, 2] }],
        reasoning: "x",
      },
      PAIR,
    );
    expect(result.valid).toBe(false);
  });

  it("rejects a scopeNarrowing entry whose newScopes mixes strings and non-strings (every, not some, must pass)", () => {
    // A mixed array where at least one entry IS a string would wrongly pass an
    // `.some(...)`-based check — this specifically distinguishes `.every` from `.some`.
    const result = validateJudgment(
      {
        disposition: "split_scope",
        scopeNarrowing: [{ factId: "fact-1", newScopes: ["region:eu", 42] }],
        reasoning: "x",
      },
      PAIR,
    );
    expect(result).toEqual({ valid: false, reason: "scopeNarrowing[0].newScopes must be an array of strings" });
  });
});

describe("validateJudgment — unresolved", () => {
  it("accepts a valid unresolved judgment with no disposition-specific fields", () => {
    const result = validateJudgment({ disposition: "unresolved", reasoning: "insufficient evidence" }, PAIR);
    expect(result).toEqual({
      valid: true,
      judgment: { disposition: "unresolved", reasoning: "insufficient evidence" },
    });
  });
});
