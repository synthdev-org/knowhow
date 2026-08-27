// Unit tests for Layer 3 (RAPTOR) prompt construction + response parsing
// (docs/plans/plan-phase-5.md "Layer 3 — RAPTOR summaries" — "prompt +
// parser (same established style) calling ChatModel.generateJSON"). Mirrors
// layer5-hyde.test.ts's structure: pays particular attention to the failure
// path, since this arm must THROW on a malformed/empty summary, never
// degrade to a sentinel (same convention as Layer 5).

import { describe, expect, it } from "vitest";

import {
  buildLayer3Prompt,
  Layer3EmptyClusterError,
  Layer3ResponseShapeError,
  parseLayer3Response,
} from "./layer3-raptor-summary.js";

describe("buildLayer3Prompt", () => {
  it("includes every chunk's text", () => {
    const prompt = buildLayer3Prompt(["The pricing engine uses GoRules.", "Rates vary by region."]);

    expect(prompt).toContain("The pricing engine uses GoRules.");
    expect(prompt).toContain("Rates vary by region.");
  });

  it("asks for the summary field in a JSON shape", () => {
    const prompt = buildLayer3Prompt(["some content"]);

    expect(prompt).toContain('"summary"');
  });

  it("throws Layer3EmptyClusterError for an empty cluster — never silently prompts on nothing", () => {
    expect(() => buildLayer3Prompt([])).toThrow(Layer3EmptyClusterError);
  });

  it("works for a single-member cluster", () => {
    const prompt = buildLayer3Prompt(["only member"]);

    expect(prompt).toContain("only member");
  });

  it("numbers each passage 1-indexed, in order, separated by a blank line", () => {
    const prompt = buildLayer3Prompt(["The pricing engine uses GoRules.", "Rates vary by region."]);

    // Guards both the 1-indexing (index + 1, not index - 1) and the "\n\n"
    // join separator between numbered passages — neither is observable via
    // a bare toContain of each chunk's text alone.
    expect(prompt).toContain("[1]\nThe pricing engine uses GoRules.\n\n[2]\nRates vary by region.");
  });

  it("numbers a single-member cluster [1], not [0] or [-1]", () => {
    const prompt = buildLayer3Prompt(["only member"]);

    expect(prompt).toContain("[1]\nonly member");
  });
});

describe("parseLayer3Response", () => {
  it("returns the summary string for a well-shaped response", () => {
    const result = parseLayer3Response({ summary: "This cluster covers pricing and regional rates." });

    expect(result).toBe("This cluster covers pricing and regional rates.");
  });

  it.each([
    ["a non-object", "not an object"],
    ["null", null],
    ["an array", ["summary"]],
  ])("throws Layer3ResponseShapeError when the response is %s", (_label, raw) => {
    expect(() => parseLayer3Response(raw)).toThrow(Layer3ResponseShapeError);
  });

  it("throws when summary is missing", () => {
    expect(() => parseLayer3Response({})).toThrow(Layer3ResponseShapeError);
  });

  it("throws (never returns a sentinel/empty string) when summary is an empty string", () => {
    expect(() => parseLayer3Response({ summary: "" })).toThrow(Layer3ResponseShapeError);
  });

  it("throws when summary is whitespace-only", () => {
    expect(() => parseLayer3Response({ summary: "   " })).toThrow(Layer3ResponseShapeError);
  });

  it("throws when summary is not a string", () => {
    expect(() => parseLayer3Response({ summary: 12345 })).toThrow(Layer3ResponseShapeError);
  });

  it('reports the "expected a JSON object" reason for a non-null, non-object response (e.g. a string)', () => {
    // A raw response that is neither null nor typeof "object" (a string,
    // here) must be rejected by the *first* shape check, with its specific
    // reason text — not fall through to the "summary must be a non-empty
    // string" branch, which would also throw the same error class but with
    // the wrong diagnostic reason.
    expect(() => parseLayer3Response("not an object")).toThrow(
      'enrichment/ Layer 3 (summarizeCluster): model response did not match the expected shape — expected a JSON object',
    );
  });

  it('reports the "expected a JSON object" reason (not the summary-field reason) for null', () => {
    expect(() => parseLayer3Response(null)).toThrow(
      'enrichment/ Layer 3 (summarizeCluster): model response did not match the expected shape — expected a JSON object',
    );
  });

  it('reports the exact "summary must be a non-empty string" reason when summary is missing', () => {
    expect(() => parseLayer3Response({})).toThrow(
      'enrichment/ Layer 3 (summarizeCluster): model response did not match the expected shape — "summary" must be a non-empty string',
    );
  });

  it("names thrown shape errors Layer3ResponseShapeError", () => {
    let thrown: Error | undefined;
    try {
      parseLayer3Response(null);
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown?.name).toBe("Layer3ResponseShapeError");
  });
});

describe("Layer3EmptyClusterError", () => {
  it("carries the exact non-empty-array message", () => {
    expect(() => buildLayer3Prompt([])).toThrow(
      "enrichment/ Layer 3 (summarizeCluster): chunks must be a non-empty array — nothing to summarize",
    );
  });

  it("is named Layer3EmptyClusterError", () => {
    let thrown: Error | undefined;
    try {
      buildLayer3Prompt([]);
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown?.name).toBe("Layer3EmptyClusterError");
  });
});
