import { describe, expect, it } from "vitest";

import { EmbeddingTokenizer } from "./embedding-tokenizer.js";

describe("EmbeddingTokenizer", () => {
  it("delegates countTokens to the injected embedding/ token counter", () => {
    const fakeCounter = { countTokens: (text: string) => text.length };
    const tokenizer = new EmbeddingTokenizer(fakeCounter);

    expect(tokenizer.countTokens("twelve chars")).toBe(12);
  });

  it("returns exactly what the collaborator returns, with no transformation", () => {
    const fakeCounter = { countTokens: () => 0 };
    const tokenizer = new EmbeddingTokenizer(fakeCounter);

    expect(tokenizer.countTokens("anything")).toBe(0);
  });
});
