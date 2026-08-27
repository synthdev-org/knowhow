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

import { XenovaReranker } from "./xenova-reranker.js";

// A stand-in for the real `text-classification` pipeline: an object exposing
// the `tokenizer`/`model` pair this adapter drives directly (`_call()` from
// `@xenova/transformers` isn't used here — see the adapter's own docstring),
// so `scorePairs()` runs its full path without downloading a real model.
function fakeClassifier() {
  return {
    tokenizer: vi.fn((texts: string[]) => ({ input_ids: texts.map(() => [0, 1, 2]) })),
    model: vi.fn(async (inputs: { input_ids: unknown[] }) => ({
      logits: { data: new Float32Array(inputs.input_ids.length).fill(0.5) },
    })),
  };
}

describe("XenovaReranker lazy pipeline loading", () => {
  beforeEach(() => {
    pipelineMock.mockReset();
  });

  it("does not load the pipeline just from being constructed", () => {
    pipelineMock.mockResolvedValue(fakeClassifier());

    new XenovaReranker();

    expect(pipelineMock).not.toHaveBeenCalled();
  });

  it("loads the pipeline exactly once across repeated scorePairs() calls", async () => {
    pipelineMock.mockResolvedValue(fakeClassifier());
    const reranker = new XenovaReranker();

    await reranker.scorePairs("first query", ["a", "b"]);
    await reranker.scorePairs("second query", ["c"]);

    expect(pipelineMock).toHaveBeenCalledTimes(1);
  });

  it("passes the configured model id to the pipeline factory", async () => {
    pipelineMock.mockResolvedValue(fakeClassifier());
    const reranker = new XenovaReranker("Xenova/some-other-reranking-model");

    await reranker.scorePairs("query", ["candidate"]);

    expect(pipelineMock).toHaveBeenCalledWith(
      "text-classification",
      "Xenova/some-other-reranking-model",
    );
  });

  it("tokenizes each pair as (query, candidate) — the order ms-marco-MiniLM-L-6-v2 was fine-tuned on", async () => {
    const classifier = fakeClassifier();
    pipelineMock.mockResolvedValue(classifier);
    const reranker = new XenovaReranker();

    await reranker.scorePairs("a fixed query", ["candidate one", "candidate two"]);

    expect(classifier.tokenizer).toHaveBeenCalledWith(
      ["a fixed query", "a fixed query"],
      expect.objectContaining({ text_pair: ["candidate one", "candidate two"] }),
    );
  });

  it("chunks tokenize+infer into sub-batches for a candidate window larger than the internal chunk size (plan-audit finding, fixed 2026-08-13: a single call over the whole window tokenizes synchronously and blocks the event loop for the whole burst), returning scores in the original order", async () => {
    // Preserves `text_pair` onto the returned "tokenized" object (unlike
    // `fakeClassifier()` above) so `model` can echo back a per-candidate
    // score derived from it — lets this test prove ordering survives
    // chunking, not just call count.
    const classifier = {
      tokenizer: vi.fn((texts: string[], opts: { text_pair: string[] }) => ({
        input_ids: texts.map(() => [0, 1, 2]),
        text_pair: opts.text_pair,
      })),
      model: vi.fn(async (inputs: { text_pair: string[] }) => ({
        logits: { data: Float32Array.from(inputs.text_pair.map((c) => Number(c.replace("candidate-", "")))) },
      })),
    };
    pipelineMock.mockResolvedValue(classifier);
    const reranker = new XenovaReranker();
    const candidates = Array.from({ length: 10 }, (_, i) => `candidate-${i}`);

    const scores = await reranker.scorePairs("query", candidates);

    // Internal chunk size is 8 — 10 candidates split into [0..8) and [8..10).
    expect(classifier.tokenizer).toHaveBeenCalledTimes(2);
    expect(classifier.tokenizer.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ text_pair: candidates.slice(0, 8) }));
    expect(classifier.tokenizer.mock.calls[1]?.[1]).toEqual(expect.objectContaining({ text_pair: candidates.slice(8, 10) }));
    expect(scores).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("makes exactly one tokenizer/model call for a candidate window at or under the internal chunk size", async () => {
    const classifier = fakeClassifier();
    pipelineMock.mockResolvedValue(classifier);
    const reranker = new XenovaReranker();

    await reranker.scorePairs("query", Array.from({ length: 8 }, (_, i) => `candidate-${i}`));

    expect(classifier.tokenizer).toHaveBeenCalledTimes(1);
    expect(classifier.model).toHaveBeenCalledTimes(1);
  });

  // Plan-audit finding, fixed 2026-08-13: a RERANKING_MODEL pointed at a
  // multi-class/multi-label checkpoint (instead of the expected single-output
  // regression/cross-encoder head) would previously flatten more (or fewer)
  // logits into `scores` than there were candidates, silently misaligning
  // every score after the first mismatched chunk.
  it("throws a diagnostic error when the model emits more than one logit per candidate", async () => {
    const classifier = {
      tokenizer: vi.fn((texts: string[]) => ({ input_ids: texts.map(() => [0, 1, 2]) })),
      // 2 candidates in, but a 2-logit-per-input classification head means 4
      // logits out — a shape mismatch this adapter must catch, not silently
      // flatten.
      model: vi.fn(async (inputs: { input_ids: unknown[] }) => ({
        logits: { data: new Float32Array(inputs.input_ids.length * 2).fill(0.5) },
      })),
    };
    pipelineMock.mockResolvedValue(classifier);
    const reranker = new XenovaReranker("Xenova/some-multi-label-model");

    await expect(reranker.scorePairs("query", ["a", "b"])).rejects.toThrow(
      /emitted 4 logits for 2 candidates.*single-output regression\/cross-encoder checkpoint/,
    );
  });

  it("throws a diagnostic error when the model emits fewer logits than candidates", async () => {
    const classifier = {
      tokenizer: vi.fn((texts: string[]) => ({ input_ids: texts.map(() => [0, 1, 2]) })),
      model: vi.fn(async () => ({
        logits: { data: new Float32Array(1).fill(0.5) },
      })),
    };
    pipelineMock.mockResolvedValue(classifier);
    const reranker = new XenovaReranker();

    await expect(reranker.scorePairs("query", ["a", "b", "c"])).rejects.toThrow(/emitted 1 logits for 3 candidates/);
  });

  // Code-review finding, fixed 2026-08-13: cooperative cancellation via an
  // optional AbortSignal, checked only at the between-chunk yield point
  // (`scorePairs`'s own docstring) — tokenize+inference within one chunk is
  // synchronous, uninterruptible CPU-bound work.
  describe("AbortSignal", () => {
    it("throws when the signal is already aborted, without ever tokenizing/inferring", async () => {
      const classifier = fakeClassifier();
      pipelineMock.mockResolvedValue(classifier);
      const reranker = new XenovaReranker();
      const controller = new AbortController();
      controller.abort();

      await expect(reranker.scorePairs("query", ["a"], controller.signal)).rejects.toThrow(/aborted/);
      expect(classifier.tokenizer).not.toHaveBeenCalled();
      expect(classifier.model).not.toHaveBeenCalled();
    });

    it("stops before starting the next chunk once aborted mid-call, never tokenizing/inferring the remaining candidates", async () => {
      const controller = new AbortController();
      const classifier = {
        tokenizer: vi.fn((texts: string[]) => ({ input_ids: texts.map(() => [0, 1, 2]) })),
        model: vi.fn(async (inputs: { input_ids: unknown[] }) => {
          // Simulate the caller (search/app's withTimeout) giving up while
          // this chunk's inference is still in flight.
          controller.abort();
          return { logits: { data: new Float32Array(inputs.input_ids.length).fill(0.5) } };
        }),
      };
      pipelineMock.mockResolvedValue(classifier);
      const reranker = new XenovaReranker();
      const candidates = Array.from({ length: 10 }, (_, i) => `candidate-${i}`); // chunk size 8 -> 2 chunks

      await expect(reranker.scorePairs("query", candidates, controller.signal)).rejects.toThrow(/aborted/);

      expect(classifier.tokenizer).toHaveBeenCalledTimes(1); // only chunk 1 — chunk 2 never started
      expect(classifier.model).toHaveBeenCalledTimes(1);
    });

    it("completes normally when the signal never aborts", async () => {
      const classifier = fakeClassifier();
      pipelineMock.mockResolvedValue(classifier);
      const reranker = new XenovaReranker();
      const controller = new AbortController();

      await expect(reranker.scorePairs("query", ["a", "b"], controller.signal)).resolves.toEqual([0.5, 0.5]);
    });
  });

  describe("warmup", () => {
    it("triggers the pipeline load", async () => {
      pipelineMock.mockResolvedValue(fakeClassifier());
      const reranker = new XenovaReranker();

      await reranker.warmup();

      expect(pipelineMock).toHaveBeenCalledTimes(1);
    });

    it("means a later scorePairs call does not load the pipeline again", async () => {
      pipelineMock.mockResolvedValue(fakeClassifier());
      const reranker = new XenovaReranker();

      await reranker.warmup();
      await reranker.scorePairs("query", ["a"]);

      expect(pipelineMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("load failure recovery", () => {
    // Regression test for the fix `@knowhow/lazy-load`'s `lazyAsync` now
    // owns: a naive `pipelinePromise ??= pipeline(...)` cache previously
    // cached a REJECTED promise forever — `??=` only re-assigns on a nullish
    // field, and a rejected Promise object isn't nullish, so a single
    // transient load failure (e.g. a network blip) permanently wedged
    // reranking into fallback for the rest of the process's life
    // (code-review finding, fixed 2026-08-13).
    it("retries the pipeline load on the next call after a failed load, instead of permanently failing", async () => {
      pipelineMock.mockRejectedValueOnce(new Error("transient network failure")).mockResolvedValueOnce(fakeClassifier());
      const reranker = new XenovaReranker();

      await expect(reranker.scorePairs("query", ["a"])).rejects.toThrow("transient network failure");
      await expect(reranker.scorePairs("query", ["a"])).resolves.toEqual([0.5]);

      expect(pipelineMock).toHaveBeenCalledTimes(2);
    });

    it("does not re-trigger a load once the pipeline has loaded successfully", async () => {
      pipelineMock.mockResolvedValue(fakeClassifier());
      const reranker = new XenovaReranker();

      await reranker.scorePairs("query", ["a"]);
      await reranker.scorePairs("query", ["b"]);

      expect(pipelineMock).toHaveBeenCalledTimes(1);
    });
  });
});
