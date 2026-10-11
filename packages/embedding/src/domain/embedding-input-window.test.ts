import { describe, expect, it } from "vitest";

import {
  evaluateEmbeddingInputFit,
  FALLBACK_EMBEDDING_WINDOW_TOKENS,
  resolveEmbeddingWindowTokens,
} from "./embedding-input-window.js";

describe("resolveEmbeddingWindowTokens", () => {
  it("uses a positive finite model_max_length verbatim (512)", () => {
    expect(resolveEmbeddingWindowTokens(512)).toBe(512);
  });

  it("uses a positive finite model_max_length verbatim (256)", () => {
    expect(resolveEmbeddingWindowTokens(256)).toBe(256);
  });

  it("falls back to 512 when model_max_length is undefined", () => {
    expect(resolveEmbeddingWindowTokens(undefined)).toBe(FALLBACK_EMBEDDING_WINDOW_TOKENS);
  });

  it("falls back to 512 when model_max_length is null", () => {
    expect(resolveEmbeddingWindowTokens(null)).toBe(FALLBACK_EMBEDDING_WINDOW_TOKENS);
  });

  it("falls back to 512 when model_max_length is 0", () => {
    expect(resolveEmbeddingWindowTokens(0)).toBe(FALLBACK_EMBEDDING_WINDOW_TOKENS);
  });

  it("falls back to 512 when model_max_length is negative", () => {
    expect(resolveEmbeddingWindowTokens(-1)).toBe(FALLBACK_EMBEDDING_WINDOW_TOKENS);
  });

  it("falls back to 512 when model_max_length is NaN", () => {
    expect(resolveEmbeddingWindowTokens(Number.NaN)).toBe(FALLBACK_EMBEDDING_WINDOW_TOKENS);
  });

  it("falls back to 512 when model_max_length is Infinity", () => {
    expect(resolveEmbeddingWindowTokens(Number.POSITIVE_INFINITY)).toBe(FALLBACK_EMBEDDING_WINDOW_TOKENS);
  });
});

describe("evaluateEmbeddingInputFit", () => {
  it("reports fit with zero overflow when the input count equals the window exactly", () => {
    expect(evaluateEmbeddingInputFit(512, 512)).toEqual({ fits: true, overflowTokens: 0 });
  });

  it("reports one overflowing token when the input count is one over the window", () => {
    expect(evaluateEmbeddingInputFit(513, 512)).toEqual({ fits: false, overflowTokens: 1 });
  });

  it("reports the full excess when the input is well over the window", () => {
    expect(evaluateEmbeddingInputFit(1024, 512)).toEqual({ fits: false, overflowTokens: 512 });
  });

  it("reports fit for a zero-token input", () => {
    expect(evaluateEmbeddingInputFit(0, 512)).toEqual({ fits: true, overflowTokens: 0 });
  });
});
