// Unit tests for Layer 4 (GraphRAG community summarization) prompt
// construction + response parsing (docs/plans/plan-phase-5.md "Layer 4 —
// GraphRAG"). Mirrors layer3-raptor-summary.test.ts's structure — its direct
// structural analog (same "summarize a cluster of texts" prompt/parse shape,
// same hard-throw-never-degrade failure convention) — including the
// empty-input and shape-error cases that were previously untested here.

import { describe, expect, it } from "vitest";

import {
  buildLayer4CommunitySummaryPrompt,
  Layer4CommunitySummaryResponseShapeError,
  Layer4EmptyCommunityError,
  parseLayer4CommunitySummaryResponse,
} from "./layer4-community-summary.js";

describe("buildLayer4CommunitySummaryPrompt", () => {
  it("includes every member summary's text", () => {
    const prompt = buildLayer4CommunitySummaryPrompt([
      "The pricing engine service.",
      "The GoRules symbol it depends on.",
    ]);

    expect(prompt).toContain("The pricing engine service.");
    expect(prompt).toContain("The GoRules symbol it depends on.");
  });

  it("asks for the summary field in a JSON shape", () => {
    const prompt = buildLayer4CommunitySummaryPrompt(["some member summary"]);

    expect(prompt).toContain('"summary"');
  });

  it("throws Layer4EmptyCommunityError for an empty community — never silently prompts on nothing", () => {
    expect(() => buildLayer4CommunitySummaryPrompt([])).toThrow(Layer4EmptyCommunityError);
  });

  it("throws Layer4EmptyCommunityError with the exact non-empty-array message and name", () => {
    expect(() => buildLayer4CommunitySummaryPrompt([])).toThrow(
      "enrichment/ Layer 4 (summarizeCommunity): memberSummaries must be a non-empty array — nothing to summarize",
    );
    try {
      buildLayer4CommunitySummaryPrompt([]);
      throw new Error("expected buildLayer4CommunitySummaryPrompt to throw");
    } catch (error) {
      expect((error as Error).name).toBe("Layer4EmptyCommunityError");
    }
  });

  it("works for a single-member community", () => {
    const prompt = buildLayer4CommunitySummaryPrompt(["only member"]);

    expect(prompt).toContain("only member");
  });

  it("numbers members starting at [1] and increasing by one, in input order — never index-1-based", () => {
    const prompt = buildLayer4CommunitySummaryPrompt(["first member", "second member", "third member"]);

    expect(prompt).toContain("[1]\nfirst member");
    expect(prompt).toContain("[2]\nsecond member");
    expect(prompt).toContain("[3]\nthird member");
  });

  it("separates numbered members with a blank line (double newline), not a bare join", () => {
    const prompt = buildLayer4CommunitySummaryPrompt(["alpha member", "beta member"]);

    expect(prompt).toContain("[1]\nalpha member\n\n[2]\nbeta member");
    // A bare join("") would glue the two entries together with no separator at all.
    expect(prompt).not.toContain("alpha member[2]");
  });
});

describe("parseLayer4CommunitySummaryResponse", () => {
  it("returns the summary string for a well-shaped response", () => {
    const result = parseLayer4CommunitySummaryResponse({
      summary: "This community centers on the pricing engine and its dependencies.",
    });

    expect(result).toBe("This community centers on the pricing engine and its dependencies.");
  });

  it.each([
    ["a non-object", "not an object"],
    ["null", null],
    ["an array", ["summary"]],
  ])("throws Layer4CommunitySummaryResponseShapeError when the response is %s", (_label, raw) => {
    expect(() => parseLayer4CommunitySummaryResponse(raw)).toThrow(Layer4CommunitySummaryResponseShapeError);
  });

  it('throws with reason "expected a JSON object" for a primitive (non-object) response', () => {
    expect(() => parseLayer4CommunitySummaryResponse("not an object")).toThrow(
      'enrichment/ Layer 4 (summarizeCommunity): model response did not match the expected shape — expected a JSON object',
    );
  });

  it('throws with reason "expected a JSON object" for a null response, not the missing-summary reason', () => {
    expect(() => parseLayer4CommunitySummaryResponse(null)).toThrow(
      'enrichment/ Layer 4 (summarizeCommunity): model response did not match the expected shape — expected a JSON object',
    );
  });

  it('throws with the missing-summary reason (not "expected a JSON object") for an array response, since an array is typeof "object" and non-null', () => {
    expect(() => parseLayer4CommunitySummaryResponse(["summary"])).toThrow(
      'enrichment/ Layer 4 (summarizeCommunity): model response did not match the expected shape — "summary" must be a non-empty string',
    );
  });

  it("sets .name to Layer4CommunitySummaryResponseShapeError on the thrown error", () => {
    try {
      parseLayer4CommunitySummaryResponse(null);
      throw new Error("expected parseLayer4CommunitySummaryResponse to throw");
    } catch (error) {
      expect((error as Error).name).toBe("Layer4CommunitySummaryResponseShapeError");
    }
  });

  it("throws when summary is missing", () => {
    expect(() => parseLayer4CommunitySummaryResponse({})).toThrow(Layer4CommunitySummaryResponseShapeError);
  });

  it('throws with the exact missing-summary message when summary is missing', () => {
    expect(() => parseLayer4CommunitySummaryResponse({})).toThrow(
      'enrichment/ Layer 4 (summarizeCommunity): model response did not match the expected shape — "summary" must be a non-empty string',
    );
  });

  it("throws (never returns a sentinel/empty string) when summary is an empty string", () => {
    expect(() => parseLayer4CommunitySummaryResponse({ summary: "" })).toThrow(
      Layer4CommunitySummaryResponseShapeError,
    );
  });

  it("throws when summary is whitespace-only", () => {
    expect(() => parseLayer4CommunitySummaryResponse({ summary: "   " })).toThrow(
      Layer4CommunitySummaryResponseShapeError,
    );
  });

  it("throws when summary is not a string", () => {
    expect(() => parseLayer4CommunitySummaryResponse({ summary: 12345 })).toThrow(
      Layer4CommunitySummaryResponseShapeError,
    );
  });
});
