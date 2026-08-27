// Phase 0 — unit coverage for the llm-provider config loader. Per
// docs/rules/rule-testing.md rule 1 ("new logic requires a unit test in the
// same change, no exceptions for small functions with a branch or
// invariant"), this pure env-reading function gets direct unit coverage
// asserting on its returned shape (rule 2: behavior/observable state, not
// implementation).

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadLlmProviderConfig } from "../config/llm-provider.config.js";

const ALL_LLM_PROVIDER_ENV_VARS = [
  "LLM_PROVIDER",
  "LLM_PROVIDER_ENDPOINT",
  "LLM_BASE_URL",
  "LLM_MODEL",
  "BEDROCK_REGION",
  "BEDROCK_MODEL_ID",
  "VERTEX_PROJECT_ID",
  "VERTEX_LOCATION",
  "VERTEX_MODEL_ID",
] as const;

describe("loadLlmProviderConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns every configured provider var, grouped per backend, when all are set", () => {
    vi.stubEnv("LLM_PROVIDER", "lm-studio");
    vi.stubEnv("LLM_PROVIDER_ENDPOINT", "http://localhost:1234/v1");
    vi.stubEnv("LLM_BASE_URL", "http://localhost:1234/v1");
    vi.stubEnv("LLM_MODEL", "local-model");
    vi.stubEnv("BEDROCK_REGION", "us-east-1");
    vi.stubEnv("BEDROCK_MODEL_ID", "anthropic.claude-x");
    vi.stubEnv("VERTEX_PROJECT_ID", "my-project");
    vi.stubEnv("VERTEX_LOCATION", "us-central1");
    vi.stubEnv("VERTEX_MODEL_ID", "gemini-x");

    expect(loadLlmProviderConfig()).toEqual({
      provider: "lm-studio",
      endpoint: "http://localhost:1234/v1",
      lmStudio: { baseUrl: "http://localhost:1234/v1", model: "local-model" },
      bedrock: { region: "us-east-1", modelId: "anthropic.claude-x" },
      vertex: { projectId: "my-project", location: "us-central1", modelId: "gemini-x" },
    });
  });

  it("returns undefined for every field when no env var is set, except bedrock's model-id default", () => {
    for (const key of ALL_LLM_PROVIDER_ENV_VARS) {
      vi.stubEnv(key, undefined);
    }

    expect(loadLlmProviderConfig()).toEqual({
      provider: undefined,
      endpoint: undefined,
      lmStudio: { baseUrl: undefined, model: undefined },
      // BEDROCK_MODEL_ID falls back to the Claude Sonnet-class default
      // (spec-indexing.md "Open decisions") when unset — the composition
      // root's own doc comment (apps/server/src/main.ts's
      // `selectRawChatModel`) and packages/llm-provider/'s bedrock.ts both
      // reference this loader as the default's home.
      bedrock: { region: undefined, modelId: "anthropic.claude-3-5-sonnet-20241022-v2:0" },
      vertex: { projectId: undefined, location: undefined, modelId: undefined },
    });
  });
});
