// Unit tests for Layer 1 prompt construction + response parsing
// (docs/plans/plan-phase-1.md "5. enrichment/" — "Tests": "prompt-construction
// and response-parsing logic ... for Layer 1 ... this phase"). No ChatModel
// involved here — these are the pure functions `enricher.ts` calls.

import { describe, expect, it } from "vitest";

import { buildLayer1Prompt, Layer1ResponseShapeError, parseLayer1Response } from "./layer1-prefix-fusion.js";

describe("buildLayer1Prompt", () => {
  it("includes the chunk content verbatim", () => {
    const prompt = buildLayer1Prompt("Calculate() returns the current rate.");

    expect(prompt).toContain("Calculate() returns the current rate.");
  });

  it("asks for the three named fields in a JSON shape", () => {
    const prompt = buildLayer1Prompt("some content");

    expect(prompt).toContain('"summary"');
    expect(prompt).toContain('"intent"');
    expect(prompt).toContain('"questions"');
  });
});

describe("parseLayer1Response", () => {
  it("returns a ChunkEnrichment for a well-shaped response", () => {
    const result = parseLayer1Response({
      summary: "Explains how the pricing engine calculates a rate.",
      intent: "Understanding how rates are calculated.",
      questions: ["How does the pricing engine calculate a rate?", "What does Calculate() return?"],
    });

    expect(result).toEqual({
      summary: "Explains how the pricing engine calculates a rate.",
      intent: "Understanding how rates are calculated.",
      questions: ["How does the pricing engine calculate a rate?", "What does Calculate() return?"],
    });
  });

  it.each([
    ["a non-object", "not an object"],
    ["null", null],
    ["an array", ["summary", "intent", "questions"]],
  ])("throws Layer1ResponseShapeError when the response is %s", (_label, raw) => {
    expect(() => parseLayer1Response(raw)).toThrow(Layer1ResponseShapeError);
  });

  it("throws when summary is missing", () => {
    expect(() => parseLayer1Response({ intent: "x", questions: ["a?"] })).toThrow(Layer1ResponseShapeError);
  });

  it("throws when summary is an empty string", () => {
    expect(() => parseLayer1Response({ summary: "  ", intent: "x", questions: ["a?"] })).toThrow(
      Layer1ResponseShapeError,
    );
  });

  it("throws when intent is not a string", () => {
    expect(() => parseLayer1Response({ summary: "x", intent: 42, questions: ["a?"] })).toThrow(
      Layer1ResponseShapeError,
    );
  });

  it("throws when intent is an empty string", () => {
    expect(() => parseLayer1Response({ summary: "x", intent: "   ", questions: ["a?"] })).toThrow(
      Layer1ResponseShapeError,
    );
  });

  it("throws when questions is missing", () => {
    expect(() => parseLayer1Response({ summary: "x", intent: "y" })).toThrow(Layer1ResponseShapeError);
  });

  it("throws when questions is not an array", () => {
    expect(() => parseLayer1Response({ summary: "x", intent: "y", questions: "a?" })).toThrow(
      Layer1ResponseShapeError,
    );
  });

  it("returns a ChunkEnrichment with an empty questions array for content with no natural question", () => {
    const result = parseLayer1Response({
      summary: "Welsh translation strings for the validation error messages.",
      intent: "Finding the Welsh validation error copy.",
      questions: [],
    });

    expect(result).toEqual({
      summary: "Welsh translation strings for the validation error messages.",
      intent: "Finding the Welsh validation error copy.",
      questions: [],
    });
  });

  it("throws when questions contains a non-string element", () => {
    expect(() => parseLayer1Response({ summary: "x", intent: "y", questions: ["a?", 3] })).toThrow(
      Layer1ResponseShapeError,
    );
  });
});
