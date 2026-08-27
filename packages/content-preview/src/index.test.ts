import { describe, expect, it } from "vitest";

import { DEFAULT_CONTENT_PREVIEW_CHARS, truncateContent } from "./index.js";

describe("truncateContent", () => {
  it("leaves content under the threshold unmodified, with truncated: false and fullLength equal to its own length", () => {
    const result = truncateContent("hello", 500);
    expect(result).toEqual({ content: "hello", truncated: false, fullLength: 5, previewLength: 5 });
  });

  it("truncates content over the threshold, with truncated: true and fullLength equal to the UNTRUNCATED length", () => {
    const content = "a".repeat(600);
    const result = truncateContent(content, 500);
    expect(result.truncated).toBe(true);
    expect(result.content).toBe("a".repeat(500));
    expect(result.fullLength).toBe(600);
    expect(result.previewLength).toBe(500);
  });

  it("exact-boundary: content whose length equals maxChars is NOT truncated (below-or-equal, per R3.2's 'below which content is never truncated')", () => {
    const content = "a".repeat(500);
    const result = truncateContent(content, 500);
    expect(result.truncated).toBe(false);
    expect(result.content).toBe(content);
    expect(result.fullLength).toBe(500);
    expect(result.previewLength).toBe(500);
  });

  it("exact-boundary + 1: content one character over maxChars IS truncated, to exactly maxChars characters", () => {
    const content = "a".repeat(501);
    const result = truncateContent(content, 500);
    expect(result.truncated).toBe(true);
    expect(result.content).toHaveLength(500);
    expect(result.fullLength).toBe(501);
    expect(result.previewLength).toBe(500);
  });

  it("defaults maxChars to DEFAULT_CONTENT_PREVIEW_CHARS when omitted, mirroring computeOverfetchLimit's optional-override shape", () => {
    const content = "a".repeat(DEFAULT_CONTENT_PREVIEW_CHARS + 1);
    const result = truncateContent(content);
    expect(result.truncated).toBe(true);
    expect(result.content).toHaveLength(DEFAULT_CONTENT_PREVIEW_CHARS);
  });

  it("R3.4: never splits a surrogate pair — an astral-plane emoji straddling the cut point is either fully included or fully excluded, never half", () => {
    // U+1F600 (😀) is a surrogate pair in UTF-16 (2 code units, 1 code
    // point). Placing it exactly at the cut boundary (maxChars=3) proves
    // truncateContent iterates by code point, not raw index: a naive
    // `content.slice(0, 3)` would cut mid-surrogate-pair here and produce an
    // unpaired lone surrogate.
    const content = "ab😀cd"; // code points: a, b, 😀, c, d (5 code points; "😀" is 2 UTF-16 units)
    const result = truncateContent(content, 3);
    expect(result.truncated).toBe(true);
    // The third code point (😀) is included whole, never split.
    expect(result.content).toBe("ab😀");
    expect([...result.content]).toHaveLength(3);
    expect(result.previewLength).toBe(3);
    // No lone (unpaired) surrogate in the output.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(result.content)).toBe(false);
  });

  it("R3.4 / multi-byte: fullLength counts Unicode code points, not UTF-16 code units, for content containing surrogate pairs", () => {
    const content = "😀😀"; // 2 code points, 4 UTF-16 code units
    const result = truncateContent(content, 500);
    expect(result.fullLength).toBe(2);
    expect(content.length).toBe(4); // sanity check: UTF-16 .length would have said 4, not 2
  });

  it("handles empty content without truncating", () => {
    const result = truncateContent("", 500);
    expect(result).toEqual({ content: "", truncated: false, fullLength: 0, previewLength: 0 });
  });
});
