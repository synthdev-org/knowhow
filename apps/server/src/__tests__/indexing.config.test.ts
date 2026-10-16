// Unit coverage for the indexing/ config loader (composition-root wiring
// stage — extended beyond the Phase 0 stub's single INDEXING_CHUNK_SIZE_TOKENS
// knob; see config/indexing.config.ts's own doc comment for the full
// rationale). Pure functions reading process.env / a plain config object, so
// per docs/rules/rule-testing.md rule 1 these need unit tests in the same
// change as the loader itself.

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildChunkerOverrides, loadIndexingConfig } from "../config/indexing.config.js";

describe("loadIndexingConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("parses INDEXING_CHUNK_SIZE_TOKENS to a number when set", () => {
    vi.stubEnv("INDEXING_CHUNK_SIZE_TOKENS", "512");

    expect(loadIndexingConfig()).toEqual({
      chunkSizeTokens: 512,
      chunker: { targetTokens: undefined, prefixReserveTokens: undefined, overlapTokens: undefined },
      tokenizerModel: undefined,
      raptor: {
        enabled: false,
        intervalMs: 6 * 60 * 60 * 1000,
        tenantIds: [],
        membershipThreshold: undefined,
        globalNNeighbors: undefined,
        localNNeighbors: undefined,
      },
      communityDetection: {
        enabled: false,
        intervalMs: 6 * 60 * 60 * 1000,
        tenantIds: [],
      },
      resolution: {
        intervalMs: 24 * 60 * 60 * 1000,
        containerTimeoutMs: 2 * 60 * 60 * 1000,
        tenantIndexBuildTimeoutMs: 10 * 60 * 1000,
      },
      recurringWindowsEnabled: true,
      hybridRetrievalEnabled: false,
      skipUnchangedShadow: false,
      dedupSalt: "",
      llmProvider: undefined,
    });
  });

  it("falls back to undefined when INDEXING_CHUNK_SIZE_TOKENS is unset", () => {
    vi.stubEnv("INDEXING_CHUNK_SIZE_TOKENS", undefined);

    expect(loadIndexingConfig().chunkSizeTokens).toBeUndefined();
  });

  // Regression coverage (code-review finding, fixed 2026-08-13): every
  // numeric knob below now goes through `parseOptionalNumber` instead of a
  // bare `Number(raw)` — blank falls through to unset (not `0`) and a
  // non-numeric value throws a named config error at load time (not a
  // silent `NaN` that only explodes later, deep inside RAPTOR/chunking).
  describe("fail-fast numeric parsing (code-review finding, fixed 2026-08-13)", () => {
    it.each([
      ["INDEXING_CHUNK_SIZE_TOKENS"],
      ["INDEXING_CHUNK_TARGET_TOKENS"],
      ["INDEXING_CHUNK_PREFIX_RESERVE_TOKENS"],
      ["INDEXING_CHUNK_OVERLAP_TOKENS"],
      ["INDEXING_RAPTOR_INTERVAL_MS"],
      ["INDEXING_RAPTOR_MEMBERSHIP_THRESHOLD"],
      ["INDEXING_RAPTOR_GLOBAL_N_NEIGHBORS"],
      ["INDEXING_RAPTOR_LOCAL_N_NEIGHBORS"],
      ["INDEXING_COMMUNITY_DETECTION_INTERVAL_MS"],
      ["INDEXING_RESOLUTION_INTERVAL_MS"],
      ["INDEXING_RESOLUTION_CONTAINER_TIMEOUT_MS"],
    ])("throws a named config error for a non-numeric %s instead of silently producing NaN", (envVar) => {
      vi.stubEnv(envVar, "not-a-number");

      expect(() => loadIndexingConfig()).toThrow(`${envVar} must be a number, got "not-a-number"`);
    });

    it("treats a blank INDEXING_CHUNK_TARGET_TOKENS as unset, not 0", () => {
      vi.stubEnv("INDEXING_CHUNK_TARGET_TOKENS", "");

      expect(loadIndexingConfig().chunker.targetTokens).toBeUndefined();
    });

    it("treats a blank INDEXING_RAPTOR_INTERVAL_MS as unset, falling back to the 6-hour default", () => {
      vi.stubEnv("INDEXING_RAPTOR_INTERVAL_MS", "");

      expect(loadIndexingConfig().raptor.intervalMs).toBe(6 * 60 * 60 * 1000);
    });
  });

  it("parses the chunker override knobs to numbers when set", () => {
    vi.stubEnv("INDEXING_CHUNK_TARGET_TOKENS", "600");
    vi.stubEnv("INDEXING_CHUNK_PREFIX_RESERVE_TOKENS", "100");
    vi.stubEnv("INDEXING_CHUNK_OVERLAP_TOKENS", "50");

    expect(loadIndexingConfig().chunker).toEqual({
      targetTokens: 600,
      prefixReserveTokens: 100,
      overlapTokens: 50,
    });
  });

  it("reads INDEXING_TOKENIZER_MODEL as a passthrough string", () => {
    vi.stubEnv("INDEXING_TOKENIZER_MODEL", "Xenova/some-tokenizer");

    expect(loadIndexingConfig().tokenizerModel).toBe("Xenova/some-tokenizer");
  });

  describe("raptor (Layer 3, plan-phase-5.md)", () => {
    it("is disabled with an empty tenantIds list when INDEXING_RAPTOR_TENANT_IDS is unset", () => {
      const raptor = loadIndexingConfig().raptor;

      expect(raptor.enabled).toBe(false);
      expect(raptor.tenantIds).toEqual([]);
    });

    it("enables and parses a comma-separated tenant id list, trimming whitespace", () => {
      vi.stubEnv("INDEXING_RAPTOR_TENANT_IDS", " tenant-a, tenant-b ,tenant-c");

      const raptor = loadIndexingConfig().raptor;

      expect(raptor.enabled).toBe(true);
      expect(raptor.tenantIds).toEqual(["tenant-a", "tenant-b", "tenant-c"]);
    });

    it("ignores an empty-string tenant id list", () => {
      vi.stubEnv("INDEXING_RAPTOR_TENANT_IDS", "   ");

      expect(loadIndexingConfig().raptor.enabled).toBe(false);
    });

    it("defaults intervalMs to 6 hours when unset", () => {
      expect(loadIndexingConfig().raptor.intervalMs).toBe(6 * 60 * 60 * 1000);
    });

    it("parses INDEXING_RAPTOR_INTERVAL_MS when set", () => {
      vi.stubEnv("INDEXING_RAPTOR_INTERVAL_MS", "1000");

      expect(loadIndexingConfig().raptor.intervalMs).toBe(1000);
    });

    it("parses the tuning knobs (membershipThreshold, global/local nNeighbors) when set", () => {
      vi.stubEnv("INDEXING_RAPTOR_MEMBERSHIP_THRESHOLD", "0.2");
      vi.stubEnv("INDEXING_RAPTOR_GLOBAL_N_NEIGHBORS", "40");
      vi.stubEnv("INDEXING_RAPTOR_LOCAL_N_NEIGHBORS", "5");

      const raptor = loadIndexingConfig().raptor;

      expect(raptor.membershipThreshold).toBe(0.2);
      expect(raptor.globalNNeighbors).toBe(40);
      expect(raptor.localNNeighbors).toBe(5);
    });

    it("leaves the tuning knobs undefined when unset — the adapter applies its own defaults", () => {
      const raptor = loadIndexingConfig().raptor;

      expect(raptor.membershipThreshold).toBeUndefined();
      expect(raptor.globalNNeighbors).toBeUndefined();
      expect(raptor.localNNeighbors).toBeUndefined();
    });
  });

  describe("communityDetection (Layer 4, plan-phase-5.md)", () => {
    it("is disabled with an empty tenantIds list when INDEXING_COMMUNITY_DETECTION_TENANT_IDS is unset", () => {
      const communityDetection = loadIndexingConfig().communityDetection;

      expect(communityDetection.enabled).toBe(false);
      expect(communityDetection.tenantIds).toEqual([]);
    });

    it("enables and parses a comma-separated tenant id list, trimming whitespace", () => {
      vi.stubEnv("INDEXING_COMMUNITY_DETECTION_TENANT_IDS", " tenant-a, tenant-b ,tenant-c");

      const communityDetection = loadIndexingConfig().communityDetection;

      expect(communityDetection.enabled).toBe(true);
      expect(communityDetection.tenantIds).toEqual(["tenant-a", "tenant-b", "tenant-c"]);
    });

    it("ignores an empty-string tenant id list", () => {
      vi.stubEnv("INDEXING_COMMUNITY_DETECTION_TENANT_IDS", "   ");

      expect(loadIndexingConfig().communityDetection.enabled).toBe(false);
    });

    it("defaults intervalMs to 6 hours when unset", () => {
      expect(loadIndexingConfig().communityDetection.intervalMs).toBe(6 * 60 * 60 * 1000);
    });

    it("parses INDEXING_COMMUNITY_DETECTION_INTERVAL_MS when set", () => {
      vi.stubEnv("INDEXING_COMMUNITY_DETECTION_INTERVAL_MS", "2000");

      expect(loadIndexingConfig().communityDetection.intervalMs).toBe(2000);
    });

    it("is configured independently from raptor's tenantIds/intervalMs", () => {
      vi.stubEnv("INDEXING_RAPTOR_TENANT_IDS", "raptor-tenant");
      vi.stubEnv("INDEXING_COMMUNITY_DETECTION_TENANT_IDS", "community-tenant");

      const config = loadIndexingConfig();

      expect(config.raptor.tenantIds).toEqual(["raptor-tenant"]);
      expect(config.communityDetection.tenantIds).toEqual(["community-tenant"]);
    });
  });

  // docs/plans/plan-code-ast-analysis.md Phase 4 — deliberately carries no
  // tenantIds/enabled of its own; the composition root reuses raptor's
  // verbatim (this config's own doc comment on `ResolutionConfig`).
  describe("resolution (docs/plans/plan-code-ast-analysis.md Phase 4)", () => {
    it("defaults intervalMs to 24 hours (nightly) when unset", () => {
      expect(loadIndexingConfig().resolution.intervalMs).toBe(24 * 60 * 60 * 1000);
    });

    it("parses INDEXING_RESOLUTION_INTERVAL_MS when set", () => {
      vi.stubEnv("INDEXING_RESOLUTION_INTERVAL_MS", "5000");

      expect(loadIndexingConfig().resolution.intervalMs).toBe(5000);
    });

    it("defaults containerTimeoutMs to 2 hours when unset", () => {
      expect(loadIndexingConfig().resolution.containerTimeoutMs).toBe(2 * 60 * 60 * 1000);
    });

    it("parses INDEXING_RESOLUTION_CONTAINER_TIMEOUT_MS when set", () => {
      vi.stubEnv("INDEXING_RESOLUTION_CONTAINER_TIMEOUT_MS", "9000");

      expect(loadIndexingConfig().resolution.containerTimeoutMs).toBe(9000);
    });

    it("treats a blank INDEXING_RESOLUTION_INTERVAL_MS as unset, falling back to the 24-hour default", () => {
      vi.stubEnv("INDEXING_RESOLUTION_INTERVAL_MS", "");

      expect(loadIndexingConfig().resolution.intervalMs).toBe(24 * 60 * 60 * 1000);
    });

    // Decision 16 (docs/plans/plan-workstream-d.md Phase 1/2) — the new tenant-wide
    // candidate-index build step's own wall-clock cap.
    it("defaults tenantIndexBuildTimeoutMs to 10 minutes when unset", () => {
      expect(loadIndexingConfig().resolution.tenantIndexBuildTimeoutMs).toBe(10 * 60 * 1000);
    });

    it("parses INDEXING_RESOLUTION_TENANT_INDEX_BUILD_TIMEOUT_MS when set", () => {
      vi.stubEnv("INDEXING_RESOLUTION_TENANT_INDEX_BUILD_TIMEOUT_MS", "9000");

      expect(loadIndexingConfig().resolution.tenantIndexBuildTimeoutMs).toBe(9000);
    });
  });

  // Decision D1 / Assumption A9 (docs/plans/plan-context-intelligence.md):
  // the recurring-window filter's runtime kill switch — same
  // `enabledUnlessLiterallyFalse` default-on convention as
  // `RECONCILIATION_ENABLED` (reconciliation.config.test.ts's own coverage).
  describe("recurringWindowsEnabled (Decision D1 / Assumption A9)", () => {
    it("defaults to true when INDEXING_RECURRING_WINDOWS is unset", () => {
      expect(loadIndexingConfig().recurringWindowsEnabled).toBe(true);
    });

    it("disables only on the literal string \"false\"", () => {
      vi.stubEnv("INDEXING_RECURRING_WINDOWS", "false");

      expect(loadIndexingConfig().recurringWindowsEnabled).toBe(false);
    });

    it("stays enabled for a typo'd value instead of silently disabling", () => {
      vi.stubEnv("INDEXING_RECURRING_WINDOWS", "flase");

      expect(loadIndexingConfig().recurringWindowsEnabled).toBe(true);
    });

    it("stays enabled for an empty string", () => {
      vi.stubEnv("INDEXING_RECURRING_WINDOWS", "");

      expect(loadIndexingConfig().recurringWindowsEnabled).toBe(true);
    });
  });

  // docs/plans/plan-workstream-3.md A4/Phase 5 — default OFF, `=== "true"`.
  describe("hybridRetrievalEnabled (INDEXING_HYBRID_RETRIEVAL)", () => {
    it("defaults to false when unset", () => {
      expect(loadIndexingConfig().hybridRetrievalEnabled).toBe(false);
    });

    it("enables only on the literal string \"true\"", () => {
      vi.stubEnv("INDEXING_HYBRID_RETRIEVAL", "true");

      expect(loadIndexingConfig().hybridRetrievalEnabled).toBe(true);
    });

    it.each(["TRUE", "1", "yes", "ture", "", " true"])("stays off for %j", (raw) => {
      vi.stubEnv("INDEXING_HYBRID_RETRIEVAL", raw);

      expect(loadIndexingConfig().hybridRetrievalEnabled).toBe(false);
    });
  });

  // docs/plans/plan-feihoa-indexing-provider.md Phase 4; ADR 0008 — indexing's
  // own, independent LLM_PROVIDER-shaped selector.
  describe("llmProvider (INDEXING_LLM_PROVIDER)", () => {
    it("is undefined when INDEXING_LLM_PROVIDER is unset", () => {
      expect(loadIndexingConfig().llmProvider).toBeUndefined();
    });

    it("reads INDEXING_LLM_PROVIDER as a passthrough string", () => {
      vi.stubEnv("INDEXING_LLM_PROVIDER", "feihoa");

      expect(loadIndexingConfig().llmProvider).toBe("feihoa");
    });
  });
});

describe("buildChunkerOverrides", () => {
  it("returns an empty override map when no chunker knob is set", () => {
    const config = loadIndexingConfig();

    expect(buildChunkerOverrides(config)).toEqual({});
  });

  const MINIMAL_RAPTOR_CONFIG = { enabled: false, intervalMs: 1, tenantIds: [] };
  const MINIMAL_COMMUNITY_DETECTION_CONFIG = { enabled: false, intervalMs: 1, tenantIds: [] };
  const MINIMAL_RESOLUTION_CONFIG = { intervalMs: 1, containerTimeoutMs: 1, tenantIndexBuildTimeoutMs: 1 };

  it("applies every set knob uniformly to every DocumentFormat", () => {
    const overrides = buildChunkerOverrides({
      chunker: { targetTokens: 600, prefixReserveTokens: undefined, overlapTokens: 50 },
      raptor: MINIMAL_RAPTOR_CONFIG,
      communityDetection: MINIMAL_COMMUNITY_DETECTION_CONFIG,
      resolution: MINIMAL_RESOLUTION_CONFIG,
      recurringWindowsEnabled: true,
      hybridRetrievalEnabled: false,
    });

    expect(overrides).toEqual({
      markdown: { targetTokens: 600, overlapTokens: 50 },
      plaintext: { targetTokens: 600, overlapTokens: 50 },
      html: { targetTokens: 600, overlapTokens: 50 },
      code: { targetTokens: 600, overlapTokens: 50 },
      thread: { targetTokens: 600, overlapTokens: 50 },
    });
  });

  it("omits only the unset field while including the others", () => {
    const overrides = buildChunkerOverrides({
      chunker: { prefixReserveTokens: 80 },
      raptor: MINIMAL_RAPTOR_CONFIG,
      communityDetection: MINIMAL_COMMUNITY_DETECTION_CONFIG,
      resolution: MINIMAL_RESOLUTION_CONFIG,
      recurringWindowsEnabled: true,
      hybridRetrievalEnabled: false,
    });

    expect(overrides.markdown).toEqual({ prefixReserveTokens: 80 });
  });
});
