// Phase 0 — unit coverage for the llm-usage config loader. Per
// docs/rules/rule-testing.md rule 1 ("new logic requires a unit test in the
// same change, no exceptions for small functions with a branch or
// invariant"), this pure env-reading function gets direct unit coverage
// asserting on its returned shape (rule 2: behavior/observable state, not
// implementation), including both branches of the `=== "true"` boolean-flag
// comparison so the equality check itself is exercised, not just its result.

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadLlmUsageConfig } from "../config/llm-usage.config.js";

describe("loadLlmUsageConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("enables usage tracking when LLM_USAGE_ENABLED is exactly 'true'", () => {
    vi.stubEnv("LLM_USAGE_ENABLED", "true");

    expect(loadLlmUsageConfig()).toEqual({ enabled: true });
  });

  it("disables usage tracking when LLM_USAGE_ENABLED is unset", () => {
    vi.stubEnv("LLM_USAGE_ENABLED", undefined);

    expect(loadLlmUsageConfig()).toEqual({ enabled: false });
  });

  it("disables usage tracking when LLM_USAGE_ENABLED is 'false'", () => {
    vi.stubEnv("LLM_USAGE_ENABLED", "false");

    expect(loadLlmUsageConfig()).toEqual({ enabled: false });
  });

  it("disables usage tracking when LLM_USAGE_ENABLED is a non-'true' string", () => {
    vi.stubEnv("LLM_USAGE_ENABLED", "TRUE");

    expect(loadLlmUsageConfig()).toEqual({ enabled: false });
  });
});
