import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock the vendor SDK this adapter wraps (architecture rule 14 — this module
// is the only place `@xenova/transformers` may be imported), not a type this
// module owns — per docs/rules/rule-testing.md rule 4 ("Fakes/mocks only at
// ports. Never mock a type you own outright inside the same module").
// `vi.hoisted` is required here because `vi.mock` factories are hoisted above
// regular `const` declarations; without it `pipelineMock` would be read
// before initialization.
const { pipelineMock } = vi.hoisted(() => ({ pipelineMock: vi.fn() }));

vi.mock("@xenova/transformers", () => ({
  pipeline: pipelineMock,
}));

import { XenovaEmbedder } from "./xenova-embedder.js";
import type { EmbeddingInputTruncationEvent } from "../domain/embedding-input-window.js";

// A stand-in for the real ONNX feature-extraction pipeline: an async function
// returning a Tensor-shaped `{ data }` with the 384 values this adapter's
// dimensions declare, so `embed()` runs its full path (including
// `assertValidEmbeddingVector`) without downloading a real model. The
// attached fake tokenizer (same shape the SDK's `FeatureExtractionPipeline`
// exposes — `model_max_length` + synchronous `encode`) lets the window
// policy inside `embed()` run hermetically: each whitespace-separated word
// counts as one token, which is all the tests below need — they depend on
// RELATIVE counts (inside vs. over the window), never on real tokenization.
function fakeTokenizer(modelMaxLength: number | undefined = 512) {
  return {
    model_max_length: modelMaxLength,
    encode: vi.fn((text: string) => text.split(/\s+/).filter((word) => word.length > 0)),
  };
}

function fakeExtractor(tokenizer = fakeTokenizer()) {
  // `_text` is declared (not just `...args`) so `mock.calls[i][0]` is a
  // typed string in the delegation assertions below.
  return Object.assign(vi.fn(async (_text: string) => ({ data: new Float32Array(384).fill(0.1) })), {
    tokenizer,
  });
}

// A standalone extractor with NO tokenizer attached — exercises the policy's
// "nothing to count with" guard (the real SDK type declares `tokenizer`
// non-optional, but the policy defends at runtime anyway).
function fakeExtractorWithoutTokenizer() {
  return vi.fn(async (_text: string) => ({ data: new Float32Array(384).fill(0.1) }));
}

describe("XenovaEmbedder lazy pipeline loading", () => {
  beforeEach(() => {
    pipelineMock.mockReset();
  });

  it("does not load the pipeline just from being constructed", () => {
    pipelineMock.mockResolvedValue(fakeExtractor());

    new XenovaEmbedder();

    expect(pipelineMock).not.toHaveBeenCalled();
  });

  it("loads the pipeline exactly once across repeated embed() calls", async () => {
    pipelineMock.mockResolvedValue(fakeExtractor());
    const embedder = new XenovaEmbedder();

    await embedder.embed("first call");
    await embedder.embed("second call");

    expect(pipelineMock).toHaveBeenCalledTimes(1);
  });

  it("passes the configured model id to the pipeline factory", async () => {
    pipelineMock.mockResolvedValue(fakeExtractor());
    const embedder = new XenovaEmbedder("Xenova/some-other-model");

    await embedder.embed("hello");

    expect(pipelineMock).toHaveBeenCalledWith("feature-extraction", "Xenova/some-other-model");
  });

  // Regression test for the fix `@knowhow/lazy-load`'s `lazyAsync` now owns:
  // a naive `pipelinePromise ??= pipeline(...)` cache previously cached a
  // REJECTED promise forever — `??=` only re-assigns on a nullish field, and
  // a rejected Promise object isn't nullish, so a single transient load
  // failure (e.g. a network blip) permanently wedged embedding into failure
  // for the rest of the process's life (code-review finding, fixed
  // 2026-08-13 — same fix `reranking/adapters/xenova-reranker.ts`'s own
  // pipeline load already had).
  it("retries the pipeline load on the next call after a failed load, instead of permanently failing", async () => {
    pipelineMock.mockRejectedValueOnce(new Error("transient network failure")).mockResolvedValueOnce(fakeExtractor());
    const embedder = new XenovaEmbedder();

    await expect(embedder.embed("first call")).rejects.toThrow("transient network failure");
    await expect(embedder.embed("second call")).resolves.toHaveLength(384);

    expect(pipelineMock).toHaveBeenCalledTimes(2);
  });
});

describe("XenovaEmbedder embedding-input window policy", () => {
  beforeEach(() => {
    pipelineMock.mockReset();
  });

  // spec-indexing.md 2026-10-11 amendment (embedder window): the SDK pipeline hardcodes
  // `truncation: true`, so an over-window input is silently head-kept by the
  // tokenizer. The embedder must ANNOUNCE that truncation — content-free —
  // before delegating to it.
  it("announces a content-free truncation event once when the input exceeds the model window", async () => {
    const tokenizer = fakeTokenizer(512);
    const extractor = fakeExtractor(tokenizer);
    pipelineMock.mockResolvedValue(extractor);
    const onTruncated = vi.fn<(event: EmbeddingInputTruncationEvent) => void>();
    const embedder = new XenovaEmbedder("Xenova/some-other-model", { onEmbeddingInputTruncated: onTruncated });

    // 600 single-word tokens against a 512 window → 88 tokens of overflow.
    const text = "zqsecret ".repeat(600).trim();
    await expect(embedder.embed(text)).resolves.toHaveLength(384);

    expect(onTruncated).toHaveBeenCalledTimes(1);
    const events = onTruncated.mock.calls.map((call) => call[0]);
    expect(events[0]).toEqual({
      model: "Xenova/some-other-model",
      windowTokens: 512,
      inputTokenCount: 600,
      overflowTokens: 88,
    });
    // Content-free by construction: the event's JSON must not echo any
    // fragment of the tenant text that overflowed.
    expect(JSON.stringify(events[0])).not.toContain("zqsecret");
    // Delegation contract: the truncation mechanism is still the SDK's own —
    // the extractor is called exactly once with the exact normalized text,
    // and the count itself used the same normalized text.
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(extractor.mock.calls[0][0]).toBe(text);
    expect(tokenizer.encode).toHaveBeenCalledWith(text);
  });

  it("does not announce truncation for an input within the model window", async () => {
    const extractor = fakeExtractor();
    pipelineMock.mockResolvedValue(extractor);
    const onTruncated = vi.fn<(event: EmbeddingInputTruncationEvent) => void>();
    const embedder = new XenovaEmbedder("Xenova/some-other-model", { onEmbeddingInputTruncated: onTruncated });

    // Padded input: the policy must see the TRIMMED text (the same text the
    // extractor gets — normalize-text.test.ts pins the trim semantics).
    await expect(embedder.embed("  hello window  ")).resolves.toHaveLength(384);

    expect(onTruncated).not.toHaveBeenCalled();
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(extractor.mock.calls[0][0]).toBe("hello window");
  });

  it("warns through the console by default when no listener is injected", async () => {
    const extractor = fakeExtractor();
    pipelineMock.mockResolvedValue(extractor);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const embedder = new XenovaEmbedder("Xenova/some-other-model");

      const text = "zqsecret ".repeat(600).trim();
      await expect(embedder.embed(text)).resolves.toHaveLength(384);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const [message, event] = warnSpy.mock.calls[0];
      expect(typeof message).toBe("string");
      expect(event).toEqual({
        model: "Xenova/some-other-model",
        windowTokens: 512,
        inputTokenCount: 600,
        overflowTokens: 88,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("falls back to the 512-token window when the tokenizer does not report model_max_length", async () => {
    const extractor = fakeExtractor(fakeTokenizer(undefined));
    pipelineMock.mockResolvedValue(extractor);
    const onTruncated = vi.fn<(event: EmbeddingInputTruncationEvent) => void>();
    const embedder = new XenovaEmbedder("Xenova/some-other-model", { onEmbeddingInputTruncated: onTruncated });

    const text = "zqsecret ".repeat(600).trim();
    await expect(embedder.embed(text)).resolves.toHaveLength(384);

    expect(onTruncated).toHaveBeenCalledTimes(1);
    const events = onTruncated.mock.calls.map((call) => call[0]);
    expect(events[0]).toEqual({
      model: "Xenova/some-other-model",
      windowTokens: 512,
      inputTokenCount: 600,
      overflowTokens: 88,
    });
  });

  it("skips the window policy when the loaded pipeline has no tokenizer — embed still succeeds", async () => {
    const extractor = fakeExtractorWithoutTokenizer();
    pipelineMock.mockResolvedValue(extractor);
    const onTruncated = vi.fn<(event: EmbeddingInputTruncationEvent) => void>();
    const embedder = new XenovaEmbedder("Xenova/some-other-model", { onEmbeddingInputTruncated: onTruncated });

    const text = "zqsecret ".repeat(600).trim();
    await expect(embedder.embed(text)).resolves.toHaveLength(384);

    expect(onTruncated).not.toHaveBeenCalled();
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(extractor.mock.calls[0][0]).toBe(text);
  });
});
