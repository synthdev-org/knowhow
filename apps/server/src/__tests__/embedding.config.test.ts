// Phase 0 — unit coverage for the embedding config loader. Per
// docs/rules/rule-testing.md rule 1 ("new logic requires a unit test in the
// same change, no exceptions for small functions with a branch or
// invariant"), this pure env-reading function gets direct unit coverage
// asserting on its returned shape (rule 2: behavior/observable state, not
// implementation).

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadEmbeddingConfig } from "../config/embedding.config.js";

describe("loadEmbeddingConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns the configured model id when EMBEDDING_MODEL is set", () => {
    vi.stubEnv("EMBEDDING_MODEL", "Xenova/all-MiniLM-L6-v2");

    expect(loadEmbeddingConfig()).toEqual({
      model: "Xenova/all-MiniLM-L6-v2",
    });
  });

  it("returns an undefined model when EMBEDDING_MODEL is unset", () => {
    vi.stubEnv("EMBEDDING_MODEL", undefined);

    expect(loadEmbeddingConfig()).toEqual({
      model: undefined,
    });
  });
});
