// Unit coverage for the reranking config loader (docs/rules/rule-testing.md
// rule 1). `maxConcurrent` moved here from search.config.ts (architecture
// rule 13 — plan-audit finding, fixed 2026-08-13: it configures reranking/'s
// own BoundedConcurrencyReranker adapter, not a search/-owned knob).

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadRerankingConfig } from "../config/reranking.config.js";

describe("loadRerankingConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns the configured model id when RERANKING_MODEL is set", () => {
    vi.stubEnv("RERANKING_MODEL", "Xenova/ms-marco-MiniLM-L-6-v2");

    expect(loadRerankingConfig().model).toBe("Xenova/ms-marco-MiniLM-L-6-v2");
  });

  it("returns an undefined model when RERANKING_MODEL is unset", () => {
    vi.stubEnv("RERANKING_MODEL", undefined);

    expect(loadRerankingConfig().model).toBeUndefined();
  });

  // Regression test: a set-but-blank RERANKING_MODEL previously passed
  // through as a literal "" — XenovaReranker's constructor default only
  // triggers on `undefined`, not `""`, so this used to reach `pipeline()`
  // with an empty model id instead of falling back to
  // DEFAULT_RERANKING_MODEL (code-review finding, fixed 2026-08-13).
  it("returns an undefined model when RERANKING_MODEL is blank", () => {
    vi.stubEnv("RERANKING_MODEL", "");

    expect(loadRerankingConfig().model).toBeUndefined();
  });

  it("returns an undefined model when RERANKING_MODEL is whitespace-only", () => {
    vi.stubEnv("RERANKING_MODEL", "   ");

    expect(loadRerankingConfig().model).toBeUndefined();
  });

  it("parses RERANKING_MAX_CONCURRENT to a number when set", () => {
    vi.stubEnv("RERANKING_MAX_CONCURRENT", "8");

    expect(loadRerankingConfig().maxConcurrent).toBe(8);
  });

  it("leaves maxConcurrent undefined when RERANKING_MAX_CONCURRENT is unset", () => {
    expect(loadRerankingConfig().maxConcurrent).toBeUndefined();
  });

  it("throws a named config error for a non-numeric RERANKING_MAX_CONCURRENT", () => {
    vi.stubEnv("RERANKING_MAX_CONCURRENT", "not-a-number");

    expect(() => loadRerankingConfig()).toThrow('RERANKING_MAX_CONCURRENT must be a number, got "not-a-number"');
  });
});
