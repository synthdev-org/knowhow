import { describe, expect, it } from "vitest";

import { EmptyEmbeddingInputError, normalizeEmbeddingInput } from "./normalize-text.js";

describe("normalizeEmbeddingInput", () => {
  it("returns the text unchanged when it has no surrounding whitespace", () => {
    expect(normalizeEmbeddingInput("hello world")).toBe("hello world");
  });

  it("trims leading and trailing whitespace", () => {
    expect(normalizeEmbeddingInput("  hello world  \n")).toBe("hello world");
  });

  it("throws EmptyEmbeddingInputError for an empty string", () => {
    expect(() => normalizeEmbeddingInput("")).toThrow(EmptyEmbeddingInputError);
  });

  it("throws EmptyEmbeddingInputError for whitespace-only input", () => {
    expect(() => normalizeEmbeddingInput("   \n\t  ")).toThrow(EmptyEmbeddingInputError);
  });
});
