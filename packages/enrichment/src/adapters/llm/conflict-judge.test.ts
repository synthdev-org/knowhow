// Unit tests for ConflictJudge (spec-reconciliation.md design decision 3)
// prompt construction + response parsing — mirrors layer5-hyde.test.ts's
// style, this arm's closest template. Pays particular attention to the
// validation path: reconciliation/app depends on this parser to be the first
// line of defense against an under-specified or malformed LLM response
// (spec-reconciliation.md decision 3, "never trusts the LLM output as
// already-safe to write").

import { describe, expect, it } from "vitest";

import type { ConflictJudgeFact } from "../../domain/ports.js";
import {
  buildConflictJudgePrompt,
  ConflictJudgeResponseShapeError,
  parseConflictJudgeResponse,
} from "./conflict-judge.js";

const factA: ConflictJudgeFact = {
  id: "fact-a",
  content: "The API timeout is 30 seconds.",
  context: {
    scopes: ["team:platform"],
    assertedAt: "2026-01-01T00:00:00Z",
    epistemicStatus: "stated",
    trustTier: 1,
    sensitivity: "internal",
  },
};

const factB: ConflictJudgeFact = {
  id: "fact-b",
  content: "The API timeout is 10 seconds.",
  context: {
    scopes: ["team:mobile"],
    assertedAt: "2026-06-01T00:00:00Z",
    epistemicStatus: "stated",
    trustTier: 2,
    sensitivity: "internal",
  },
};

describe("buildConflictJudgePrompt", () => {
  it("includes both facts' content", () => {
    const prompt = buildConflictJudgePrompt(factA, factB);

    expect(prompt).toContain("The API timeout is 30 seconds.");
    expect(prompt).toContain("The API timeout is 10 seconds.");
  });

  it("includes both facts' ids so the model can reference them in supersedingId/scopeNarrowing", () => {
    const prompt = buildConflictJudgePrompt(factA, factB);

    expect(prompt).toContain("fact-a");
    expect(prompt).toContain("fact-b");
  });

  it("describes the three dispositions and asks for JSON-only output", () => {
    const prompt = buildConflictJudgePrompt(factA, factB);

    expect(prompt).toContain("supersede");
    expect(prompt).toContain("split_scope");
    expect(prompt).toContain("unresolved");
    expect(prompt).toContain("JSON only");
  });
});

describe("ConflictJudgeResponseShapeError", () => {
  it("sets name to ConflictJudgeResponseShapeError and composes the message with the given reason", () => {
    const error = new ConflictJudgeResponseShapeError("some specific reason");

    expect(error.name).toBe("ConflictJudgeResponseShapeError");
    expect(error.message).toBe(
      "enrichment/ ConflictJudge (judgeConflict): model response did not match the expected shape — some specific reason",
    );
  });
});

describe("parseConflictJudgeResponse", () => {
  describe("known-good responses", () => {
    it("parses a well-shaped supersede response", () => {
      const result = parseConflictJudgeResponse({
        disposition: "supersede",
        supersedingId: "fact-b",
        reasoning: "Fact B is a more recent restatement of the same policy.",
      });

      expect(result).toEqual({
        disposition: "supersede",
        supersedingId: "fact-b",
        reasoning: "Fact B is a more recent restatement of the same policy.",
      });
    });

    it("parses a well-shaped split_scope response", () => {
      const result = parseConflictJudgeResponse({
        disposition: "split_scope",
        scopeNarrowing: [{ factId: "fact-a", newScopes: ["team:platform"] }],
        reasoning: "Both facts are true, but under different team scopes.",
      });

      expect(result).toEqual({
        disposition: "split_scope",
        scopeNarrowing: [{ factId: "fact-a", newScopes: ["team:platform"] }],
        reasoning: "Both facts are true, but under different team scopes.",
      });
    });

    it("parses a well-shaped unresolved response", () => {
      const result = parseConflictJudgeResponse({
        disposition: "unresolved",
        reasoning: "Insufficient evidence to determine which claim is current.",
      });

      expect(result).toEqual({
        disposition: "unresolved",
        reasoning: "Insufficient evidence to determine which claim is current.",
      });
    });
  });

  describe("known-bad responses", () => {
    it("throws with the exact reason when the response is not an object", () => {
      expect(() => parseConflictJudgeResponse("not an object")).toThrow(/expected a JSON object/);
    });

    it("throws with the exact reason when the response is null", () => {
      expect(() => parseConflictJudgeResponse(null)).toThrow(/expected a JSON object/);
    });

    it("throws with the exact reason when the response is an array (typeof \"object\" but not a plain object)", () => {
      expect(() => parseConflictJudgeResponse([])).toThrow(/expected a JSON object/);
    });

    it("throws with the exact reason when reasoning is missing", () => {
      expect(() => parseConflictJudgeResponse({ disposition: "unresolved" })).toThrow(
        /"reasoning" must be a non-empty string/,
      );
    });

    it("throws with the exact reason when reasoning is an empty string", () => {
      expect(() => parseConflictJudgeResponse({ disposition: "unresolved", reasoning: "" })).toThrow(
        /"reasoning" must be a non-empty string/,
      );
    });

    it("throws when reasoning is whitespace-only (trimmed empty, not just !== \"\")", () => {
      expect(() => parseConflictJudgeResponse({ disposition: "unresolved", reasoning: "   " })).toThrow(
        /"reasoning" must be a non-empty string/,
      );
    });

    it("throws with the exact reason when disposition is not one of the three literals", () => {
      expect(() => parseConflictJudgeResponse({ disposition: "obsolete", reasoning: "some reasoning" })).toThrow(
        /"disposition" must be one of "supersede", "split_scope", or "unresolved"/,
      );
    });

    it("throws when disposition is missing entirely", () => {
      expect(() => parseConflictJudgeResponse({ reasoning: "some reasoning" })).toThrow(
        ConflictJudgeResponseShapeError,
      );
    });

    it("throws with the exact reason when supersede is missing supersedingId", () => {
      expect(() => parseConflictJudgeResponse({ disposition: "supersede", reasoning: "some reasoning" })).toThrow(
        /"supersedingId" must be a non-empty string when disposition is "supersede"/,
      );
    });

    it("throws when supersede's supersedingId is an empty string", () => {
      expect(() =>
        parseConflictJudgeResponse({ disposition: "supersede", supersedingId: "", reasoning: "some reasoning" }),
      ).toThrow(ConflictJudgeResponseShapeError);
    });

    it("throws when split_scope is missing scopeNarrowing", () => {
      expect(() =>
        parseConflictJudgeResponse({ disposition: "split_scope", reasoning: "some reasoning" }),
      ).toThrow(ConflictJudgeResponseShapeError);
    });

    it("throws with the exact reason when split_scope's scopeNarrowing is an empty array", () => {
      expect(() =>
        parseConflictJudgeResponse({ disposition: "split_scope", scopeNarrowing: [], reasoning: "some reasoning" }),
      ).toThrow(/"scopeNarrowing" must be a non-empty array when disposition is "split_scope"/);
    });

    it("throws with the exact reason when a scopeNarrowing entry is null", () => {
      expect(() =>
        parseConflictJudgeResponse({
          disposition: "split_scope",
          scopeNarrowing: [null],
          reasoning: "some reasoning",
        }),
      ).toThrow(/"scopeNarrowing\[0\]" must be an object/);
    });

    it("throws with the exact reason when a scopeNarrowing entry is an array, not a plain object", () => {
      expect(() =>
        parseConflictJudgeResponse({
          disposition: "split_scope",
          scopeNarrowing: [[]],
          reasoning: "some reasoning",
        }),
      ).toThrow(/"scopeNarrowing\[0\]" must be an object/);
    });

    it("throws with the exact reason when a scopeNarrowing entry is a bare primitive (typeof !== object, not null, not an array)", () => {
      expect(() =>
        parseConflictJudgeResponse({
          disposition: "split_scope",
          scopeNarrowing: ["not-an-object"],
          reasoning: "some reasoning",
        }),
      ).toThrow(/"scopeNarrowing\[0\]" must be an object/);
    });

    it("throws with the exact reason when a scopeNarrowing entry is missing factId", () => {
      expect(() =>
        parseConflictJudgeResponse({
          disposition: "split_scope",
          scopeNarrowing: [{ newScopes: ["team:platform"] }],
          reasoning: "some reasoning",
        }),
      ).toThrow(/"scopeNarrowing\[0\]\.factId" must be a non-empty string/);
    });

    it("throws when a scopeNarrowing entry's newScopes is not an array of strings", () => {
      expect(() =>
        parseConflictJudgeResponse({
          disposition: "split_scope",
          scopeNarrowing: [{ factId: "fact-a", newScopes: "team:platform" }],
          reasoning: "some reasoning",
        }),
      ).toThrow(ConflictJudgeResponseShapeError);
    });

    it("throws with the exact reason when a scopeNarrowing entry's newScopes mixes strings and non-strings (every, not some, must pass)", () => {
      expect(() =>
        parseConflictJudgeResponse({
          disposition: "split_scope",
          scopeNarrowing: [{ factId: "fact-a", newScopes: ["team:platform", 42] }],
          reasoning: "some reasoning",
        }),
      ).toThrow(/"scopeNarrowing\[0\]\.newScopes" must be an array of strings/);
    });
  });
});
