// Phase 0 — unit coverage for the llm-provider config loader. Per
// docs/rules/rule-testing.md rule 1 ("new logic requires a unit test in the
// same change, no exceptions for small functions with a branch or
// invariant"), this pure env-reading function gets direct unit coverage
// asserting on its returned shape (rule 2: behavior/observable state, not
// implementation).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadLlmProviderConfig } from "../config/llm-provider.config.js";

const ALL_LLM_PROVIDER_ENV_VARS = [
  "LLM_PROVIDER",
  "LLM_PROVIDER_ENDPOINT",
  "LLM_BASE_URL",
  "LLM_MODEL",
  "LLM_REQUEST_TIMEOUT_MS",
  "LLM_MAX_CONCURRENCY",
  "FEIHOA_MAX_CONCURRENCY",
  "BEDROCK_REGION",
  "BEDROCK_MODEL_ID",
  "VERTEX_PROJECT_ID",
  "VERTEX_LOCATION",
  "VERTEX_MODEL_ID",
  "FEIHOA_API_KEY",
  "FEIHOA_BASE_URL",
  "FEIHOA_MODEL",
  "FEIHOA_MAX_QUEUE_WAIT_MS",
  "FEIHOA_REQUEST_TIMEOUT_MS",
  "FEIHOA_CHUNK_GAP_TIMEOUT_MS",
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
    vi.stubEnv("FEIHOA_API_KEY", "feihoa-secret");
    vi.stubEnv("FEIHOA_BASE_URL", "https://custom.feihoa.example/v1");
    vi.stubEnv("FEIHOA_MODEL", "custom-feihoa-model");
    vi.stubEnv("FEIHOA_MAX_QUEUE_WAIT_MS", "60000");
    vi.stubEnv("FEIHOA_REQUEST_TIMEOUT_MS", "5000");
    vi.stubEnv("FEIHOA_CHUNK_GAP_TIMEOUT_MS", "15000");

    expect(loadLlmProviderConfig()).toEqual({
      provider: "lm-studio",
      endpoint: "http://localhost:1234/v1",
      lmStudio: { baseUrl: "http://localhost:1234/v1", model: "local-model" },
      bedrock: { region: "us-east-1", modelId: "anthropic.claude-x" },
      vertex: { projectId: "my-project", location: "us-central1", modelId: "gemini-x" },
      feihoa: {
        apiKey: "feihoa-secret",
        baseUrl: "https://custom.feihoa.example/v1",
        model: "custom-feihoa-model",
        maxQueueWaitMs: 60000,
        requestTimeoutMs: 5000,
        chunkGapTimeoutMs: 15000,
      },
    });
  });

  it("returns undefined for every field when no env var is set, except bedrock's model-id default and feihoa's baseUrl/model defaults", () => {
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
      // FEIHOA_BASE_URL/FEIHOA_MODEL fall back to their own defaults at load
      // time (see llm-provider.config.ts's module-level comment on why this
      // diverges from lmStudio's defer-to-call-site convention) —
      // maxQueueWaitMs/requestTimeoutMs/chunkGapTimeoutMs stay undefined,
      // deferring to FeihoaChatModel's own defaults, matching
      // lmStudio.timeoutMs.
      feihoa: {
        apiKey: undefined,
        baseUrl: "https://api.feihoa.com/v1",
        model: "Qwen3.8-27B-Uncensored",
        maxQueueWaitMs: undefined,
        requestTimeoutMs: undefined,
        chunkGapTimeoutMs: undefined,
      },
    });
  });
});

// Regression coverage for the feihoa sub-block (docs/plans/plan-feihoa-
// indexing-provider.md Phase 4; ADR 0008).
describe("feihoa sub-block", () => {
  // Hermetic against the developer's ambient environment: these tests assert
  // what an UNSET variable resolves to, so a FEIHOA_API_KEY exported in the
  // shell running the suite must not leak in.
  beforeEach(() => {
    for (const key of ALL_LLM_PROVIDER_ENV_VARS) {
      vi.stubEnv(key, undefined);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults baseUrl to https://api.feihoa.com/v1 when FEIHOA_BASE_URL is unset", () => {
    expect(loadLlmProviderConfig().feihoa.baseUrl).toBe("https://api.feihoa.com/v1");
  });

  it("defaults model to Qwen3.8-27B-Uncensored when FEIHOA_MODEL is unset", () => {
    expect(loadLlmProviderConfig().feihoa.model).toBe("Qwen3.8-27B-Uncensored");
  });

  it("accepts a custom https:// FEIHOA_BASE_URL verbatim", () => {
    vi.stubEnv("FEIHOA_BASE_URL", "https://feihoa.internal.example/v2");

    expect(loadLlmProviderConfig().feihoa.baseUrl).toBe("https://feihoa.internal.example/v2");
  });

  it("throws a named config error when FEIHOA_BASE_URL is a non-https:// scheme", () => {
    vi.stubEnv("FEIHOA_BASE_URL", "http://insecure.feihoa.example/v1");

    expect(() => loadLlmProviderConfig()).toThrow(
      'FEIHOA_BASE_URL must start with "https://", got "http://insecure.feihoa.example/v1"',
    );
  });

  it("throws a named config error when FEIHOA_BASE_URL is missing a scheme entirely", () => {
    vi.stubEnv("FEIHOA_BASE_URL", "api.feihoa.com/v1");

    expect(() => loadLlmProviderConfig()).toThrow(
      'FEIHOA_BASE_URL must start with "https://", got "api.feihoa.com/v1"',
    );
  });

  it("reads FEIHOA_API_KEY as a passthrough string, undefined when unset", () => {
    expect(loadLlmProviderConfig().feihoa.apiKey).toBeUndefined();

    vi.stubEnv("FEIHOA_API_KEY", "feihoa-secret-key");
    expect(loadLlmProviderConfig().feihoa.apiKey).toBe("feihoa-secret-key");
  });

  describe("FEIHOA_MAX_QUEUE_WAIT_MS", () => {
    it("parses a valid positive integer", () => {
      vi.stubEnv("FEIHOA_MAX_QUEUE_WAIT_MS", "60000");

      expect(loadLlmProviderConfig().feihoa.maxQueueWaitMs).toBe(60000);
    });

    it("returns undefined when unset, deferring to FeihoaChatModel's own default", () => {
      expect(loadLlmProviderConfig().feihoa.maxQueueWaitMs).toBeUndefined();
    });

    it("rejects 0, never a silent zero-wait", () => {
      vi.stubEnv("FEIHOA_MAX_QUEUE_WAIT_MS", "0");

      expect(() => loadLlmProviderConfig()).toThrow('FEIHOA_MAX_QUEUE_WAIT_MS must be a positive integer, got "0"');
    });

    it("rejects a negative value", () => {
      vi.stubEnv("FEIHOA_MAX_QUEUE_WAIT_MS", "-1000");

      expect(() => loadLlmProviderConfig()).toThrow(
        'FEIHOA_MAX_QUEUE_WAIT_MS must be a positive integer, got "-1000"',
      );
    });
  });

  describe("FEIHOA_REQUEST_TIMEOUT_MS", () => {
    it("parses a valid positive integer", () => {
      vi.stubEnv("FEIHOA_REQUEST_TIMEOUT_MS", "5000");

      expect(loadLlmProviderConfig().feihoa.requestTimeoutMs).toBe(5000);
    });

    it("returns undefined when unset, deferring to FeihoaChatModel's own default", () => {
      expect(loadLlmProviderConfig().feihoa.requestTimeoutMs).toBeUndefined();
    });

    it("rejects 0, never a silent zero-wait", () => {
      vi.stubEnv("FEIHOA_REQUEST_TIMEOUT_MS", "0");

      expect(() => loadLlmProviderConfig()).toThrow('FEIHOA_REQUEST_TIMEOUT_MS must be a positive integer, got "0"');
    });

    it("rejects a negative value", () => {
      vi.stubEnv("FEIHOA_REQUEST_TIMEOUT_MS", "-1000");

      expect(() => loadLlmProviderConfig()).toThrow(
        'FEIHOA_REQUEST_TIMEOUT_MS must be a positive integer, got "-1000"',
      );
    });
  });

  describe("FEIHOA_CHUNK_GAP_TIMEOUT_MS", () => {
    it("parses a valid positive integer", () => {
      vi.stubEnv("FEIHOA_CHUNK_GAP_TIMEOUT_MS", "5000");

      expect(loadLlmProviderConfig().feihoa.chunkGapTimeoutMs).toBe(5000);
    });

    it("returns undefined when unset, deferring to FeihoaChatModel's own default", () => {
      expect(loadLlmProviderConfig().feihoa.chunkGapTimeoutMs).toBeUndefined();
    });

    it("rejects 0, never a silent zero-wait", () => {
      vi.stubEnv("FEIHOA_CHUNK_GAP_TIMEOUT_MS", "0");

      expect(() => loadLlmProviderConfig()).toThrow(
        'FEIHOA_CHUNK_GAP_TIMEOUT_MS must be a positive integer, got "0"',
      );
    });

    it("rejects a negative value", () => {
      vi.stubEnv("FEIHOA_CHUNK_GAP_TIMEOUT_MS", "-1000");

      expect(() => loadLlmProviderConfig()).toThrow(
        'FEIHOA_CHUNK_GAP_TIMEOUT_MS must be a positive integer, got "-1000"',
      );
    });
  });
});

// Regression-safety net ahead of docs/plans/plan-feihoa-indexing-provider.md
// Phase 4, which explicitly reuses this exact "route a per-adapter timeout
// var through parseOptionalPositiveInteger" pattern for
// FEIHOA_MAX_QUEUE_WAIT_MS/FEIHOA_REQUEST_TIMEOUT_MS — LLM_REQUEST_TIMEOUT_MS
// itself (lm-studio's own equivalent knob) had zero coverage until now, so
// there was no baseline proving the pattern the plan cites actually works.
describe("LLM_REQUEST_TIMEOUT_MS (lmStudio.timeoutMs)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("parses a valid positive integer into lmStudio.timeoutMs", () => {
    vi.stubEnv("LLM_REQUEST_TIMEOUT_MS", "45000");

    expect(loadLlmProviderConfig().lmStudio.timeoutMs).toBe(45000);
  });

  it("returns undefined for lmStudio.timeoutMs when LLM_REQUEST_TIMEOUT_MS is unset", () => {
    vi.stubEnv("LLM_REQUEST_TIMEOUT_MS", undefined);

    expect(loadLlmProviderConfig().lmStudio.timeoutMs).toBeUndefined();
  });

  it("throws a named config error for LLM_REQUEST_TIMEOUT_MS=0, never a silent zero-wait", () => {
    vi.stubEnv("LLM_REQUEST_TIMEOUT_MS", "0");

    expect(() => loadLlmProviderConfig()).toThrow('LLM_REQUEST_TIMEOUT_MS must be a positive integer, got "0"');
  });

  it("throws a named config error for a negative LLM_REQUEST_TIMEOUT_MS", () => {
    vi.stubEnv("LLM_REQUEST_TIMEOUT_MS", "-1000");

    expect(() => loadLlmProviderConfig()).toThrow(
      'LLM_REQUEST_TIMEOUT_MS must be a positive integer, got "-1000"',
    );
  });

  it("throws a named config error for a non-numeric LLM_REQUEST_TIMEOUT_MS instead of silently producing NaN", () => {
    vi.stubEnv("LLM_REQUEST_TIMEOUT_MS", "not-a-number");

    expect(() => loadLlmProviderConfig()).toThrow('LLM_REQUEST_TIMEOUT_MS must be a number, got "not-a-number"');
  });
});

describe("LLM_MAX_CONCURRENCY / FEIHOA_MAX_CONCURRENCY", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("parses both into their provider blocks", () => {
    vi.stubEnv("LLM_MAX_CONCURRENCY", "4");
    vi.stubEnv("FEIHOA_MAX_CONCURRENCY", "2");

    const config = loadLlmProviderConfig();

    expect(config.lmStudio.maxConcurrency).toBe(4);
    expect(config.feihoa.maxConcurrency).toBe(2);
  });

  it("leaves both undefined when unset (the adapters then default to 1)", () => {
    vi.stubEnv("LLM_MAX_CONCURRENCY", undefined);
    vi.stubEnv("FEIHOA_MAX_CONCURRENCY", undefined);

    const config = loadLlmProviderConfig();

    expect(config.lmStudio.maxConcurrency).toBeUndefined();
    expect(config.feihoa.maxConcurrency).toBeUndefined();
  });

  it("rejects LLM_MAX_CONCURRENCY=0 with a named config error", () => {
    vi.stubEnv("LLM_MAX_CONCURRENCY", "0");

    expect(() => loadLlmProviderConfig()).toThrow('LLM_MAX_CONCURRENCY must be a positive integer, got "0"');
  });
});
