import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock the vendor SDK this adapter wraps (architecture rule 14 — this file is
// the only place `@xenova/transformers` may be imported), not a type this
// module owns — per docs/rules/rule-testing.md rule 4 ("Fakes/mocks only at
// ports. Never mock a type you own outright inside the same module").
// `vi.hoisted` is required here because `vi.mock` factories are hoisted above
// regular `const` declarations; without it `fromPretrainedMock` would be read
// before initialization.
const { fromPretrainedMock } = vi.hoisted(() => ({ fromPretrainedMock: vi.fn() }));

vi.mock("@xenova/transformers", () => ({
  AutoTokenizer: { from_pretrained: fromPretrainedMock },
  pipeline: vi.fn(),
}));

import { DEFAULT_EMBEDDING_MODEL, XenovaTokenCounter } from "./xenova-embedder.js";

// A stand-in for the real PreTrainedTokenizer: `encode` deterministically
// returns one token id per whitespace-separated word, so assertions can
// reason about counts without downloading a real tokenizer.
function fakeTokenizer() {
  return {
    encode: vi.fn((text: string) => text.split(/\s+/).filter(Boolean).map((_, i) => i)),
  };
}

describe("XenovaTokenCounter", () => {
  beforeEach(() => {
    fromPretrainedMock.mockReset();
  });

  it("loads the tokenizer for the pinned default model when none is given", async () => {
    fromPretrainedMock.mockResolvedValue(fakeTokenizer());

    await XenovaTokenCounter.create();

    expect(fromPretrainedMock).toHaveBeenCalledWith(DEFAULT_EMBEDDING_MODEL);
  });

  it("loads the tokenizer for an explicitly given model id", async () => {
    fromPretrainedMock.mockResolvedValue(fakeTokenizer());

    await XenovaTokenCounter.create("Xenova/some-other-model");

    expect(fromPretrainedMock).toHaveBeenCalledWith("Xenova/some-other-model");
  });

  it("counts tokens synchronously once the tokenizer has loaded", async () => {
    fromPretrainedMock.mockResolvedValue(fakeTokenizer());
    const counter = await XenovaTokenCounter.create();

    const count = counter.countTokens("four little words");

    expect(count).toBe(3);
  });

  it("loads the tokenizer exactly once even if create is awaited before any counting", async () => {
    const tokenizer = fakeTokenizer();
    fromPretrainedMock.mockResolvedValue(tokenizer);

    const counter = await XenovaTokenCounter.create();
    counter.countTokens("first");
    counter.countTokens("second call");

    expect(fromPretrainedMock).toHaveBeenCalledTimes(1);
    expect(tokenizer.encode).toHaveBeenCalledTimes(2);
  });
});
