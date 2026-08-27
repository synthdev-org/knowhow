// Integration test — the REAL local ONNX model, per docs/rules/rule-testing.md
// rule 7 ("integration tests must use real dependencies"). This is the only
// place in Phase 1 a real model actually runs (docs/plans/plan-phase-1.md
// "embedding/" section). First run downloads the model checkpoint from the
// Hugging Face hub via @xenova/transformers' cache — expected, not a bug. If
// the sandbox running this has no network egress to the model host, this
// suite cannot pass here; see this module's build report.

import { beforeAll, describe, expect, it } from "vitest";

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
});
