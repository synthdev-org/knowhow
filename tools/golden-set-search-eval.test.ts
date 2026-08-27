// Unit coverage for golden-set-search-eval.ts's pure helper functions,
// extracted from main() to reduce its cognitive complexity (SonarQube
// typescript:S3776). Per rule-testing.md rule 1 ("New logic requires a unit
// test in the same change"), these had zero prior coverage — this file is a
// standalone eval script (tools/**, excluded from the coverage report but
// still included in vitest.config.ts's test:unit run) that main() otherwise
// only exercises against a real Postgres/embedding stack.
import { describe, expect, it } from "vitest";

import { formatRerankStatus, resolveHydeTimeoutMs, resolveRerankModel } from "./golden-set-search-eval.js";

describe("resolveHydeTimeoutMs", () => {
  it("returns undefined when neither env var is set (production default, no live LLM)", () => {
    expect(resolveHydeTimeoutMs({})).toBeUndefined();
  });

  it("widens to 60s when a live LLM provider is configured, with no explicit override", () => {
    expect(resolveHydeTimeoutMs({ GOLDEN_SET_LLM_PROVIDER: "lm-studio" })).toBe(60_000);
  });

  it("prefers an explicit GOLDEN_SET_HYDE_TIMEOUT_MS override over the live-LLM widening", () => {
    expect(
      resolveHydeTimeoutMs({ GOLDEN_SET_HYDE_TIMEOUT_MS: "5000", GOLDEN_SET_LLM_PROVIDER: "bedrock" }),
    ).toBe(5000);
  });

  it("honors an explicit override even with no live LLM provider configured", () => {
    expect(resolveHydeTimeoutMs({ GOLDEN_SET_HYDE_TIMEOUT_MS: "1234" })).toBe(1234);
  });
});

describe("resolveRerankModel", () => {
  it("returns undefined for an unset value", () => {
    expect(resolveRerankModel(undefined)).toBeUndefined();
  });

  it("returns undefined for a blank string, rather than passing '' through to XenovaReranker", () => {
    expect(resolveRerankModel("")).toBeUndefined();
    expect(resolveRerankModel("   ")).toBeUndefined();
  });

  it("passes a real model id through unchanged", () => {
    expect(resolveRerankModel("Xenova/ms-marco-MiniLM-L-6-v2")).toBe("Xenova/ms-marco-MiniLM-L-6-v2");
  });
});

describe("formatRerankStatus", () => {
  it("reports 'applied' when the query's rerank stage applied", () => {
    expect(formatRerankStatus({ rerankApplied: true, rerankFallback: false })).toBe("applied");
  });

  it("reports 'fallback' when rerank was attempted but fell back", () => {
    expect(formatRerankStatus({ rerankApplied: false, rerankFallback: true })).toBe("fallback");
  });

  it("reports 'disabled' when rerank neither applied nor fell back", () => {
    expect(formatRerankStatus({ rerankApplied: false, rerankFallback: false })).toBe("disabled");
  });
});
