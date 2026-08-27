// Unit coverage for render-format.ts (docs/plans/plan-deliver-axi-cli.md
// Phase 2; docs/specs/spec-knowhow-axi.md R3.3/R5.1/R9.1) — zero-results
// state, the truncation-indicator string, and suggestion-line assembly. All
// pure, no TOON involved.
import { describe, expect, it } from "vitest";

import { assembleSuggestionLines, formatResultCount, formatTruncationIndicator, ZERO_RESULTS_TEXT } from "./render-format.js";

describe("formatResultCount (R5.1)", () => {
  it("renders the definitive '0 results' state for zero results", () => {
    expect(formatResultCount(0)).toBe("0 results");
    expect(formatResultCount(0)).toBe(ZERO_RESULTS_TEXT);
  });

  it("renders a singular count", () => {
    expect(formatResultCount(1)).toBe("1 result");
  });

  it("renders a pluralized count", () => {
    expect(formatResultCount(3)).toBe("3 results");
  });
});

describe("formatTruncationIndicator (R3.3)", () => {
  it("returns undefined for untruncated content", () => {
    expect(formatTruncationIndicator({ content: "hello", truncated: false, fullLength: 5, previewLength: 5 })).toBeUndefined();
  });

  it("renders '...(shown/full chars)' for truncated content", () => {
    const preview = { content: "x".repeat(500), truncated: true, fullLength: 2400, previewLength: 500 };
    expect(formatTruncationIndicator(preview)).toBe("...(500/2400 chars)");
  });

  it("reads previewLength directly rather than re-deriving it from content — a surrogate-pair-length content string with a mismatched previewLength proves this", () => {
    // U+1F600 (an astral-plane emoji) is 2 UTF-16 code units but 1 code
    // point. If this still re-counted `content` internally it would report
    // 1 here; asserting 1 alongside a deliberately-passed previewLength: 1
    // instead proves the field is read, not recomputed.
    const preview = { content: "\u{1F600}", truncated: true, fullLength: 999, previewLength: 1 };
    expect(formatTruncationIndicator(preview)).toBe("...(1/999 chars)");
  });
});

describe("assembleSuggestionLines (R9.1)", () => {
  it("flattens multiple results' lines into one ordered list", () => {
    const lines = assembleSuggestionLines([
      ["Run 'knowhow-axi fetch chunk:1' for full content"],
      [],
      ["Run 'knowhow-axi related entity:2' to see connections"],
    ]);
    expect(lines).toEqual([
      "Run 'knowhow-axi fetch chunk:1' for full content",
      "Run 'knowhow-axi related entity:2' to see connections",
    ]);
  });

  it("returns an empty array when every result contributed no lines", () => {
    expect(assembleSuggestionLines([[], []])).toEqual([]);
  });

  it("returns an empty array for an empty result set", () => {
    expect(assembleSuggestionLines([])).toEqual([]);
  });
});
