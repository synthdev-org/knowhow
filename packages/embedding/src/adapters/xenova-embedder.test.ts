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

// A stand-in for the real ONNX feature-extraction pipeline: an async function
// returning a Tensor-shaped `{ data }` with the 384 values this adapter's
// dimensions declare, so `embed()` runs its full path (including
// `assertValidEmbeddingVector`) without downloading a real model.
function fakeExtractor() {
  return vi.fn(async () => ({ data: new Float32Array(384).fill(0.1) }));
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
