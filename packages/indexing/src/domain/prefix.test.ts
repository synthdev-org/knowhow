// Unit tests for assembleEmbeddingPrefix (plan-phase-2.md "Prefix assembly:
// given a fixed ChunkEnrichment, the exact prefixed embedding-input string").

import type { ChunkEnrichment } from "@knowhow/enrichment";
import { describe, expect, it } from "vitest";
import { assembleEmbeddingPrefix } from "./prefix.js";

describe("assembleEmbeddingPrefix", () => {
  it("produces the exact Summary/Intent/Questions-then-blank-line-then-content shape", () => {
    const enrichment: ChunkEnrichment = {
      summary: "This chunk explains the pricing calculation.",
      intent: "Someone wants to know how the price is calculated.",
      questions: ["How does pricing work?", "What determines the price?"],
    };

    const result = assembleEmbeddingPrefix(enrichment, "func Calculate(input Input) Price { ... }");

    expect(result).toBe(
      "Summary: This chunk explains the pricing calculation.\n" +
        "Intent: Someone wants to know how the price is calculated.\n" +
        "Questions: How does pricing work?; What determines the price?\n" +
        "\n" +
        "func Calculate(input Input) Price { ... }",
    );
  });

  it("joins multiple questions onto the single Questions line", () => {
    const enrichment: ChunkEnrichment = { summary: "s", intent: "i", questions: ["q1?", "q2?", "q3?"] };

    const result = assembleEmbeddingPrefix(enrichment, "content");

    expect(result).toContain("Questions: q1?; q2?; q3?\n");
  });

  it("leaves chunk content unmodified inside the assembled string", () => {
    const enrichment: ChunkEnrichment = { summary: "s", intent: "i", questions: ["q?"] };
    const content = "line one\nline two\n\nline three with blank line above";

    const result = assembleEmbeddingPrefix(enrichment, content);

    expect(result.endsWith(content)).toBe(true);
  });
});
