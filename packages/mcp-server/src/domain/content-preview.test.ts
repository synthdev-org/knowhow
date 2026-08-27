import { describe, expect, it } from "vitest";

import { DEFAULT_CONTENT_PREVIEW_CHARS, truncateContent } from "./content-preview.js";

describe("content-preview re-export", () => {
  it("surfaces @knowhow/content-preview's truncateContent/DEFAULT_CONTENT_PREVIEW_CHARS unchanged", () => {
    expect(DEFAULT_CONTENT_PREVIEW_CHARS).toBe(500);
    const content = "a".repeat(DEFAULT_CONTENT_PREVIEW_CHARS + 1);
    const result = truncateContent(content);
    expect(result.truncated).toBe(true);
    expect(result.content).toHaveLength(DEFAULT_CONTENT_PREVIEW_CHARS);
    expect(result.fullLength).toBe(DEFAULT_CONTENT_PREVIEW_CHARS + 1);
  });
});
