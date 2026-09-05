// Unit tests for packUnits (plan-phase-2.md "Chunker per-format strategies:
// boundary logic, the 'fits under window + prefix' invariant, overlap, empty/
// oversized/degenerate inputs"). Exercised directly against a deterministic
// fake Tokenizer, per rule-testing rule 4 (Chunker/packing is a type indexing
// owns outright).

import { describe, expect, it } from "vitest";
import type { Tokenizer } from "../ports.js";
import { packUnits } from "./packing.js";

/** Deterministic word-count tokenizer for most tests. */
const wordCountTokenizer: Tokenizer = {
  countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length,
};

/** Deterministic character-count tokenizer, used only for the
 * single-unsplittable-word edge case (a word-count tokenizer can never
 * exceed budget on a single word). */
const charCountTokenizer: Tokenizer = {
  countTokens: (text: string) => text.length,
};

describe("packUnits", () => {
  it("returns no chunks for an empty unit list", () => {
    expect(packUnits([], wordCountTokenizer, 10, 2)).toEqual([]);
  });

  it("returns no chunks when every unit is blank/whitespace-only", () => {
    expect(packUnits(["", "   ", "\n"], wordCountTokenizer, 10, 2)).toEqual([]);
  });

  it("packs multiple small units into one chunk while under budget", () => {
    const result = packUnits(["a b", "c d"], wordCountTokenizer, 10, 0);
    expect(result).toEqual([{ content: "a b\n\nc d", tokenCount: 4 }]);
  });

  it("starts a new chunk once adding the next unit would exceed the budget", () => {
    const result = packUnits(["a b", "c d", "e f", "g h"], wordCountTokenizer, 5, 0);

    // Each unit is 2 tokens; with maxTokens=5 and no overlap, at most two
    // units (4 tokens) fit per chunk before a third (6 tokens) would exceed it.
    expect(result.map((c) => c.content)).toEqual(["a b\n\nc d", "e f\n\ng h"]);
    for (const chunk of result) {
      expect(chunk.tokenCount).toBeLessThanOrEqual(5);
    }
  });

  it("carries the configured overlap from the tail of one chunk into the next", () => {
    const result = packUnits(["a b", "c d", "e f", "g h"], wordCountTokenizer, 5, 2);

    expect(result.map((c) => c.content)).toEqual(["a b\n\nc d", "c d\n\ne f", "e f\n\ng h"]);
  });

  it("trims carried overlap so a chunk never exceeds the budget even when overlap + next unit would overflow it", () => {
    // Overlap carried from the previous chunk (2 tokens: "d e") plus the next
    // ordinary (non-oversized) unit (4 tokens: "f g h i") would total 6 tokens
    // against a budget of 5 - neither piece is individually oversized, so the
    // hard-split branch never engages, but the combination still must not
    // exceed maxTokens.
    const result = packUnits(["a b c", "d e", "f g h i"], wordCountTokenizer, 5, 3);

    for (const chunk of result) {
      expect(chunk.tokenCount).toBeLessThanOrEqual(5);
    }
    // The overlap is dropped entirely to make room, rather than silently
    // exceeding the budget - the last chunk is just the new unit on its own.
    expect(result.map((c) => c.content)).toEqual(["a b c\n\nd e", "f g h i"]);
  });

  it("hard-splits a single oversized unit so every resulting piece fits the budget", () => {
    const oversizedUnit = Array.from({ length: 10 }, (_, i) => `w${i + 1}`).join(" "); // 10 "words"

    const result = packUnits([oversizedUnit], wordCountTokenizer, 4, 0);

    expect(result).toEqual([
      { content: "w1 w2 w3 w4", tokenCount: 4 },
      { content: "w5 w6 w7 w8", tokenCount: 4 },
      { content: "w9 w10", tokenCount: 2 },
    ]);
    for (const chunk of result) {
      expect(chunk.tokenCount).toBeLessThanOrEqual(4);
    }
  });

  it("flushes prior accumulated units before hard-splitting a later oversized unit", () => {
    const oversized = Array.from({ length: 6 }, (_, i) => `w${i + 1}`).join(" "); // 6 tokens, budget is 4

    const result = packUnits(["a b", oversized], wordCountTokenizer, 4, 0);

    expect(result[0]).toEqual({ content: "a b", tokenCount: 2 });
    expect(result.slice(1).every((c) => c.tokenCount <= 4)).toBe(true);
  });

  it("degenerate case: a single word longer than the budget cannot be split further and is kept whole", () => {
    const singleLongWord = "x".repeat(10); // no whitespace to split on; 10 "characters" > budget of 5

    const result = packUnits([singleLongWord], charCountTokenizer, 5, 0);

    // Documented exception to the fits-under-window invariant (see
    // hardSplitOversizedUnit's doc-comment) — this is the one case where a
    // chunk exceeds maxTokens, because there is nothing left to split on.
    expect(result).toEqual([{ content: singleLongWord, tokenCount: 10 }]);
  });

  it("throws if maxTokens is not positive (a misconfigured prefix reserve >= target)", () => {
    expect(() => packUnits(["a"], wordCountTokenizer, 0, 0)).toThrow(/maxTokens must be positive/);
    expect(() => packUnits(["a"], wordCountTokenizer, -5, 0)).toThrow(/maxTokens must be positive/);
  });
});
