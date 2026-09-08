// Unit tests for DefaultChunker (plan-phase-2.md deliverable 2 + testing
// requirement: "boundary logic, the 'fits under window + prefix' invariant,
// overlap, empty/oversized/degenerate inputs — direct against a fake/
// deterministic Tokenizer, no other fakes needed"). Chunker is a type
// indexing owns outright, so it is exercised directly here, not faked
// (rule-testing rule 4).

import { describe, expect, it } from "vitest";
import type { Document } from "../dtos.js";
import type { Tokenizer } from "../ports.js";
import { DEFAULT_CHUNKER_FORMAT_CONFIG, DefaultChunker } from "./default-chunker.js";

const wordCountTokenizer: Tokenizer = {
  countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length,
};

function makeDocument(overrides: Partial<Document> = {}): Document {
  return {
    tenantId: "tenant-1",
    source: "confluence",
    sourceID: "page-1",
    sourceUrl: null,
    title: "Doc title",
    content: "",
    format: "plaintext",
    assertedAt: "2024-01-01T00:00:00Z",
    metadata: {},
    ...overrides,
  };
}

describe("DefaultChunker", () => {
  it("produces no chunks for an empty document", () => {
    const chunker = new DefaultChunker(wordCountTokenizer);
    const doc = makeDocument({ content: "" });

    expect(chunker.chunk(doc)).toEqual([]);
  });

  it("assigns sequential zero-based chunkIndex values", () => {
    const chunker = new DefaultChunker(wordCountTokenizer, {
      plaintext: { targetTokens: 6, prefixReserveTokens: 0, overlapTokens: 0 },
    });
    const doc = makeDocument({
      format: "plaintext",
      content: "one two three\n\nfour five six\n\nseven eight nine",
    });

    const chunks = chunker.chunk(doc);

    expect(chunks.map((c) => c.chunkIndex)).toEqual(chunks.map((_, i) => i));
    expect(chunks.length).toBeGreaterThan(1);
  });

  it("never produces a chunk exceeding targetTokens - prefixReserveTokens (the fits-under-window invariant)", () => {
    const chunker = new DefaultChunker(wordCountTokenizer, {
      plaintext: { targetTokens: 10, prefixReserveTokens: 4, overlapTokens: 0 },
    });
    const doc = makeDocument({
      format: "plaintext",
      content: Array.from({ length: 8 }, (_, i) => `paragraph number ${i} with several words in it`).join("\n\n"),
    });

    const chunks = chunker.chunk(doc);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBeLessThanOrEqual(6); // 10 - 4
    }
  });

  it("populates tokenCount from the injected Tokenizer, not a character-length approximation", () => {
    const chunker = new DefaultChunker(wordCountTokenizer, {
      plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 },
    });
    const doc = makeDocument({ format: "plaintext", content: "one two three four five" });

    const [chunk] = chunker.chunk(doc);

    expect(chunk?.tokenCount).toBe(5);
  });

  it("applies a modest overlap between consecutive chunks of the same document", () => {
    const chunker = new DefaultChunker(wordCountTokenizer, {
      plaintext: { targetTokens: 4, prefixReserveTokens: 0, overlapTokens: 2 },
    });
    const doc = makeDocument({
      format: "plaintext",
      content: "a b\n\nc d\n\ne f\n\ng h",
    });

    const chunks = chunker.chunk(doc);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[1]?.content.startsWith("c d")).toBe(true); // tail of chunk 0 carried into chunk 1
  });

  it("hard-splits a single oversized paragraph so no resulting chunk exceeds the budget", () => {
    const chunker = new DefaultChunker(wordCountTokenizer, {
      plaintext: { targetTokens: 5, prefixReserveTokens: 1, overlapTokens: 0 },
    });
    const oneHugeParagraph = Array.from({ length: 20 }, (_, i) => `word${i}`).join(" ");
    const doc = makeDocument({ format: "plaintext", content: oneHugeParagraph });

    const chunks = chunker.chunk(doc);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBeLessThanOrEqual(4); // 5 - 1
    }
  });

  it("dispatches to the markdown heading-aware strategy for format='markdown'", () => {
    // targetTokens=5 (budget=5, no reserve/overlap): the heading unit ("#
    // Heading\nintro text", 4 tokens) plus the body unit ("body paragraph", 2
    // tokens) together (6) exceed the budget, so packing preserves the
    // heading-forced split instead of merging them into one chunk.
    const chunker = new DefaultChunker(wordCountTokenizer, {
      markdown: { targetTokens: 5, prefixReserveTokens: 0, overlapTokens: 0 },
    });
    const doc = makeDocument({
      format: "markdown",
      content: "# Heading\nintro text\n\nbody paragraph",
    });

    const chunks = chunker.chunk(doc);

    expect(chunks.map((c) => c.content)).toEqual(["# Heading\nintro text", "body paragraph"]);
  });

  it("dispatches to the code function-boundary strategy for format='code'", () => {
    // targetTokens=6 (budget=6, no reserve/overlap): each function unit is
    // exactly 6 tokens, so the two functions together (12) exceed the budget
    // and packing preserves the function-boundary split.
    const chunker = new DefaultChunker(wordCountTokenizer, {
      code: { targetTokens: 6, prefixReserveTokens: 0, overlapTokens: 0 },
    });
    const doc = makeDocument({
      format: "code",
      content: "function foo() {\n  return 1;\n}\n\nfunction bar() {\n  return 2;\n}",
    });

    const chunks = chunker.chunk(doc);

    expect(chunks.map((c) => c.content)).toEqual(["function foo() {\n  return 1;\n}", "function bar() {\n  return 2;\n}"]);
  });

  it("uses per-format config overrides independently — a small override for one format doesn't affect another", () => {
    const chunker = new DefaultChunker(wordCountTokenizer, {
      code: { targetTokens: 4, prefixReserveTokens: 0, overlapTokens: 0 },
    });
    const content = "one two three four five six seven eight";

    const codeChunks = chunker.chunk(makeDocument({ format: "code", content }));
    const plaintextChunks = chunker.chunk(makeDocument({ format: "plaintext", content }));

    expect(codeChunks.length).toBeGreaterThan(1); // budget 4 forces a split
    expect(plaintextChunks.length).toBe(1); // default budget (512-96=416) does not
  });

  it("falls back to DEFAULT_CHUNKER_FORMAT_CONFIG when no override is given for a format", () => {
    const chunker = new DefaultChunker(wordCountTokenizer);
    const doc = makeDocument({ format: "thread", content: "short thread content" });

    const chunks = chunker.chunk(doc);

    expect(chunks).toEqual([{ content: "short thread content", chunkIndex: 0, tokenCount: 3 }]);
    expect(DEFAULT_CHUNKER_FORMAT_CONFIG.targetTokens - DEFAULT_CHUNKER_FORMAT_CONFIG.prefixReserveTokens).toBe(416);
  });

  // docs/plans/plan-code-ast-analysis.md Phase 3 — `precomputed?.codeUnits`,
  // both branches (this stage's own testing requirement).
  describe("precomputed.codeUnits (docs/plans/plan-code-ast-analysis.md Phase 3)", () => {
    it("uses codeUnits directly, skipping splitIntoUnits's regex heuristic, when precomputed.codeUnits is present", () => {
      const chunker = new DefaultChunker(wordCountTokenizer, {
        code: { targetTokens: 6, prefixReserveTokens: 0, overlapTokens: 0 },
      });
      // Content deliberately does NOT look like the AST units below (proves
      // the regex heuristic never ran — a same-content case wouldn't
      // distinguish the two code paths).
      const doc = makeDocument({ format: "code", content: "this text is never read when codeUnits is supplied" });

      const chunks = chunker.chunk(doc, {
        codeUnits: [{ content: "function foo() {}" }, { content: "function bar() {}", symbol: undefined }],
      });

      expect(chunks.map((c) => c.content)).toEqual(["function foo() {}\n\nfunction bar() {}"]);
    });

    it("still applies packUnits' token-budgeting/overlap to precomputed codeUnits", () => {
      const chunker = new DefaultChunker(wordCountTokenizer, {
        code: { targetTokens: 3, prefixReserveTokens: 0, overlapTokens: 0 },
      });
      const doc = makeDocument({ format: "code", content: "irrelevant" });

      const chunks = chunker.chunk(doc, {
        codeUnits: [{ content: "one two three" }, { content: "four five six" }],
      });

      // Budget of 3 tokens forces each 3-word unit into its own chunk —
      // proves packUnits' own budgeting logic (untouched) still runs over
      // the precomputed unit list, not just a bare passthrough.
      expect(chunks.map((c) => c.content)).toEqual(["one two three", "four five six"]);
    });

    it("dispatches to splitIntoUnits exactly as today when precomputed is omitted", () => {
      const chunker = new DefaultChunker(wordCountTokenizer, {
        code: { targetTokens: 6, prefixReserveTokens: 0, overlapTokens: 0 },
      });
      const doc = makeDocument({
        format: "code",
        content: "function foo() {\n  return 1;\n}\n\nfunction bar() {\n  return 2;\n}",
      });

      const chunks = chunker.chunk(doc);

      expect(chunks.map((c) => c.content)).toEqual(["function foo() {\n  return 1;\n}", "function bar() {\n  return 2;\n}"]);
    });

    it("dispatches to splitIntoUnits when precomputed is given but codeUnits itself is undefined", () => {
      const chunker = new DefaultChunker(wordCountTokenizer, {
        code: { targetTokens: 6, prefixReserveTokens: 0, overlapTokens: 0 },
      });
      const doc = makeDocument({
        format: "code",
        content: "function foo() {\n  return 1;\n}",
      });

      const chunks = chunker.chunk(doc, { codeUnits: undefined });

      expect(chunks.map((c) => c.content)).toEqual(["function foo() {\n  return 1;\n}"]);
    });

    it("dispatches to splitIntoUnits (not zero chunks) when codeUnits is a present-but-empty array — e.g. an import-only file with no top-level declaration for tree-sitter's query to match", () => {
      const chunker = new DefaultChunker(wordCountTokenizer, {
        code: { targetTokens: 6, prefixReserveTokens: 0, overlapTokens: 0 },
      });
      const doc = makeDocument({
        format: "code",
        content: "import foo from './foo';",
      });

      const chunks = chunker.chunk(doc, { codeUnits: [] });

      expect(chunks.map((c) => c.content)).toEqual(["import foo from './foo';"]);
    });
  });
});
