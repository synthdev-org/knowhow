// Integration test — the REAL local ONNX cross-encoder model, per
// docs/rules/rule-testing.md rule 7 ("integration tests must use real
// dependencies"), mirroring `embedding/`'s
// `xenova-embedder.integration.test.ts`. First run downloads the model
// checkpoint from the Hugging Face hub via @xenova/transformers' cache —
// expected, not a bug. If the sandbox running this has no network egress to
// the model host, this suite cannot pass here.

import { beforeAll, describe, expect, it } from "vitest";

import { DEFAULT_RERANKING_MODEL, XenovaReranker } from "./xenova-reranker.js";

// Generous timeout: first invocation downloads and initializes the ONNX
// model, which can take well beyond the suite's default 30s
// (vitest.integration.config.ts), especially on a cold cache.
const MODEL_WARMUP_TIMEOUT_MS = 120_000;

describe("XenovaReranker (real ONNX model)", () => {
  const reranker = new XenovaReranker();

  // Warm the model once up front so every assertion below shares one
  // download/initialization instead of racing independent cold starts.
  beforeAll(async () => {
    await reranker.scorePairs("warm up the pipeline", ["a warm-up candidate"]);
  }, MODEL_WARMUP_TIMEOUT_MS);

  it(
    "reports the pinned model id",
    () => {
      expect(reranker.model).toBe(DEFAULT_RERANKING_MODEL);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "returns one score per candidate, in the same order",
    async () => {
      const candidates = ["first candidate", "second candidate", "third candidate"];

      const scores = await reranker.scorePairs("a fixed query", candidates);

      expect(scores).toHaveLength(candidates.length);
      for (const score of scores) {
        expect(Number.isFinite(score)).toBe(true);
      }
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "scores a known-relevant passage strictly higher than a known-irrelevant one",
    async () => {
      const query = "How many programming languages does BLOOM support?";
      const relevantPassage =
        "BLOOM has 176 billion parameters and can generate text in 46 languages natural " +
        "languages and 13 programming languages.";
      const irrelevantPassage =
        "The Eiffel Tower is a wrought-iron lattice tower on the Champ de Mars in Paris, " +
        "France, completed in 1889.";

      const [relevantScore, irrelevantScore] = await reranker.scorePairs(query, [
        relevantPassage,
        irrelevantPassage,
      ]);

      expect(relevantScore).toBeGreaterThan(irrelevantScore);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );
});
