// Integration test — the REAL local ONNX model, per docs/rules/rule-testing.md
// rule 7 ("integration tests must use real dependencies"). This is the only
// place in Phase 1 a real model actually runs (docs/plans/plan-phase-1.md
// "embedding/" section). First run downloads the model checkpoint from the
// Hugging Face hub via @xenova/transformers' cache — expected, not a bug. If
// the sandbox running this has no network egress to the model host, this
// suite cannot pass here; see this module's build report.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_EMBEDDING_MODEL, XenovaEmbedder } from "./xenova-embedder.js";

// Generous timeouts: first invocation downloads and initializes the ONNX
// model, which can take well beyond the suite's default 30s
// (vitest.integration.config.ts), especially on a cold cache.
const MODEL_WARMUP_TIMEOUT_MS = 120_000;

describe("XenovaEmbedder (real ONNX model)", () => {
  const embedder = new XenovaEmbedder();

  // Warm the model once up front so both assertions below share one
  // download/initialization instead of racing two independent cold starts.
  beforeAll(async () => {
    await embedder.embed("warm up the pipeline");
  }, MODEL_WARMUP_TIMEOUT_MS);

  // plan-workstream-6.md D6: multi-query continuations re-embed carried rewrite
  // texts, which only reproduces page 1's pool if one text embeds identically twice.
  it(
    "embeds the same text twice in-process to an identical vector",
    async () => {
      const text = "how does the rollout of the new billing service work";
      expect(await embedder.embed(text)).toEqual(await embedder.embed(text));
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "reports the pinned model id",
    () => {
      expect(embedder.model).toBe(DEFAULT_EMBEDDING_MODEL);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "returns a vector with exactly 384 dimensions",
    async () => {
      const vector = await embedder.embed("knowhow indexes documents from multiple sources.");

      expect(vector).toHaveLength(384);
      expect(embedder.dimensions).toBe(384);
      for (const value of vector) {
        expect(Number.isFinite(value)).toBe(true);
      }
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "is deterministic — the same input embeds to an identical vector twice",
    async () => {
      const text = "the same chunk of text, embedded twice.";

      const first = await embedder.embed(text);
      const second = await embedder.embed(text);

      expect(second).toEqual(first);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "produces different vectors for different input",
    async () => {
      const a = await embedder.embed("apples and oranges");
      const b = await embedder.embed("quantum mechanics and general relativity");

      expect(a).not.toEqual(b);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  // Explicit-truncation proofs (spec-indexing.md 2026-10-11 amendment (embedder window)) — real
  // tokenizer, real ONNX: the two behaviors below are the end-to-end guard
  // for the window policy inside embed(), including against an SDK upgrade
  // changing the vendor truncation internals (the plan's risk note: the
  // delegation relies on @xenova/transformers 2.17.2's hardcoded
  // `truncation: true` + model_max_length clamp).
  describe("embedding-input window policy (real tokenizer)", () => {
    let warnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      // The shared `embedder` above is constructed with no options, so
      // over-window inputs reach the default listener — console.warn.
      warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    it(
      "announces a structured truncation event for an over-window input and still returns a 384-dim vector",
      async () => {
        // 1200 single-word tokens — well past the pinned model's 512-token
        // model_max_length — so the SDK's head-keep truncation definitely
        // fires.
        const vector = await embedder.embed("word ".repeat(1200));

        expect(warnSpy).toHaveBeenCalledTimes(1);
        const [message, event] = warnSpy.mock.calls[0];
        expect(typeof message).toBe("string");
        expect(event).toMatchObject({
          model: DEFAULT_EMBEDDING_MODEL,
          windowTokens: 512,
        });
        const truncationEvent = event as { windowTokens: number; inputTokenCount: number; overflowTokens: number };
        expect(truncationEvent.inputTokenCount).toBeGreaterThan(512);
        expect(truncationEvent.overflowTokens).toBeGreaterThan(0);
        // The event is content-free: 1200 copies of "word" must not leak
        // into it.
        expect(JSON.stringify(event)).not.toContain("word ".repeat(2));

        // The truncated input still embeds to a valid 384-dim vector of
        // finite floats (the SDK's head-keep cut is the truncation mechanism;
        // the announcement does not alter the path).
        expect(vector).toHaveLength(384);
        for (const value of vector) {
          expect(Number.isFinite(value)).toBe(true);
        }
      },
      MODEL_WARMUP_TIMEOUT_MS,
    );

    it(
      "produces no truncation warning for an in-window input",
      async () => {
        const vector = await embedder.embed("knowhow indexes documents from multiple sources.");

        expect(warnSpy).not.toHaveBeenCalled();
        expect(vector).toHaveLength(384);
      },
      MODEL_WARMUP_TIMEOUT_MS,
    );
  });
});
