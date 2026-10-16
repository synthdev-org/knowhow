// Unit coverage for ../tooling/wiki-admin-cli.ts's dispatch logic
// (`runWikiAdminCli`) — the plan-compliance gap-fix's actual new logic
// (rule-testing rule 1). Every dependency is a hand-rolled fake satisfying
// `WikiAdminCliDeps` (rule-testing rule 4 — fakes/mocks only at ports); no
// Postgres, no `pg` mock, no other `@knowhow/*` package construction —
// `buildDeps()` (the real wiring) is intentionally out of this file's scope,
// same status as run-migrations-cli.ts/lint-schema-rls.ts's own thin,
// not-independently-unit-tested `pg` wiring.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ProposalNotFoundError,
  ProposalNotPendingError,
  TenantConfigNotFoundError,
  type StructureChangeProposalRecord,
  type StructureObservationRecord,
} from "@knowhow/wiki";

import { buildRunConfluenceExport, runWikiAdminCli, selectRawChatModelForCli, type WikiAdminCliDeps } from "../tooling/wiki-admin-cli.js";
import type { LlmProviderConfig } from "../config/llm-provider.config.js";

function proposal(overrides: Partial<StructureChangeProposalRecord> = {}): StructureChangeProposalRecord {
  return {
    id: "p-1",
    tenantId: "t-1",
    diff: { entries: [{ page: { slug: "widgets", title: "Widgets", kind: "entity", memberEntityIds: ["e-1"], sidebarPath: "", status: "published", origin: "reconciled" }, reason: "added", signals: {} }] },
    proposedAt: "2026-07-24T00:00:00.000Z",
    status: "pending",
    reviewedBy: null,
    reviewedAt: null,
    ...overrides,
  };
}

function observation(overrides: Partial<StructureObservationRecord> = {}): StructureObservationRecord {
  return {
    id: "o-1",
    tenantId: "t-1",
    observedAt: "2026-07-24T00:00:00.000Z",
    rerunRef: "rerun-1",
    groupings: [{ candidateId: "entity:e-1", memberEntityIds: ["e-1"] }],
    signature: { nodes: [] },
    ...overrides,
  };
}

function buildDeps(overrides: Partial<WikiAdminCliDeps> = {}): WikiAdminCliDeps {
  return {
    structureStore: {
      listPendingProposals: vi.fn(async () => [proposal()]),
      getProposal: vi.fn(async (_tenantId: string, proposalId: string) => (proposalId === "p-1" ? proposal() : null)),
    },
    observeStructure: { execute: vi.fn(async () => observation()) },
    reconcileStructure: { execute: vi.fn(async () => proposal()) },
    approveStructureChange: { execute: vi.fn(async () => proposal({ status: "approved" })) },
    rejectStructureChange: { execute: vi.fn(async () => proposal({ status: "rejected" })) },
    runConfluenceExport: {
      execute: vi.fn(async () => ({ outcome: "completed" as const, created: 1, updated: 0, skippedVersionConflict: 0, failed: 0 })),
    },
    evaluateGoLiveReadiness: {
      execute: vi.fn(async () => ({
        tenantConfig: { tenantId: "t-1", accessLevel: "internal" as const, status: "active" as const, createdAt: "x", updatedAt: "x" },
        activated: true,
        frontDoorPage: { id: "fd-1", tenantId: "t-1", slug: "front-door", title: "Home", kind: "front_door" as const, memberEntityIds: [], sidebarPath: "", status: "published" as const, origin: "reconciled" as const, createdAt: "x", updatedAt: "x" },
      })),
    },
    ...overrides,
  };
}

describe("runWikiAdminCli", () => {
  it("prints usage and exits 1 when no command is given", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const code = await runWikiAdminCli([], buildDeps());
    expect(code).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
    logSpy.mockRestore();
  });

  it("prints usage and exits 0 for the help command", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const code = await runWikiAdminCli(["help"], buildDeps());
    expect(code).toBe(0);
    logSpy.mockRestore();
  });

  it("rejects an unknown command", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const code = await runWikiAdminCli(["bogus"], buildDeps());
    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('unknown command "bogus"'));
    errorSpy.mockRestore();
  });

  describe("list-proposals", () => {
    it("requires a tenantId", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["list-proposals"], buildDeps());
      expect(code).toBe(1);
      errorSpy.mockRestore();
    });

    it("prints the pending proposals as JSON", async () => {
      const deps = buildDeps();
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["list-proposals", "t-1"], deps);
      expect(code).toBe(0);
      expect(deps.structureStore.listPendingProposals).toHaveBeenCalledWith("t-1");
      const printed = JSON.parse((logSpy.mock.calls[0]?.[0] as string) ?? "[]") as Array<{ id: string; entries: number }>;
      expect(printed[0]?.id).toBe("p-1");
      expect(printed[0]?.entries).toBe(1);
      logSpy.mockRestore();
    });
  });

  describe("inspect-proposal", () => {
    it("prints the full diff JSON for a known proposal", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["inspect-proposal", "t-1", "p-1"], buildDeps());
      expect(code).toBe(0);
      const printed = JSON.parse((logSpy.mock.calls[0]?.[0] as string) ?? "{}") as StructureChangeProposalRecord;
      expect(printed.diff.entries).toHaveLength(1);
      logSpy.mockRestore();
    });

    it("exits 1 for an unknown proposal id", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["inspect-proposal", "t-1", "does-not-exist"], buildDeps());
      expect(code).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("no proposal"));
      errorSpy.mockRestore();
    });
  });

  describe("approve-proposal", () => {
    it("calls ApproveStructureChange and reports the new status", async () => {
      const deps = buildDeps();
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["approve-proposal", "t-1", "p-1", "reviewer-1"], deps);
      expect(code).toBe(0);
      expect(deps.approveStructureChange.execute).toHaveBeenCalledWith("t-1", "p-1", "reviewer-1");
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("status=approved"));
      logSpy.mockRestore();
    });

    it("maps ProposalNotFoundError to a clean exit-1 message, not a stack trace", async () => {
      const deps = buildDeps({
        approveStructureChange: {
          execute: vi.fn(async () => {
            throw new ProposalNotFoundError("missing-id");
          }),
        },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["approve-proposal", "t-1", "missing-id", "reviewer-1"], deps);
      expect(code).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("no structure_change_proposal found"));
      errorSpy.mockRestore();
    });

    it("maps ProposalNotPendingError to a clean exit-1 message", async () => {
      const deps = buildDeps({
        approveStructureChange: {
          execute: vi.fn(async () => {
            throw new ProposalNotPendingError("p-1", "approved");
          }),
        },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["approve-proposal", "t-1", "p-1", "reviewer-1"], deps);
      expect(code).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('is "approved", not "pending"'));
      errorSpy.mockRestore();
    });

    it("requires tenantId, proposalId, and reviewedBy", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["approve-proposal", "t-1"], buildDeps());
      expect(code).toBe(1);
      errorSpy.mockRestore();
    });
  });

  describe("reject-proposal", () => {
    it("calls RejectStructureChange and reports the new status", async () => {
      const deps = buildDeps();
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["reject-proposal", "t-1", "p-1", "reviewer-1"], deps);
      expect(code).toBe(0);
      expect(deps.rejectStructureChange.execute).toHaveBeenCalledWith("t-1", "p-1", "reviewer-1");
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("status=rejected"));
      logSpy.mockRestore();
    });
  });

  describe("observe", () => {
    it("calls ObserveStructure and reports the grouping count", async () => {
      const deps = buildDeps();
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["observe", "t-1", "rerun-1"], deps);
      expect(code).toBe(0);
      expect(deps.observeStructure.execute).toHaveBeenCalledWith("t-1", "rerun-1");
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("1 candidate grouping"));
      logSpy.mockRestore();
    });

    it("maps TenantConfigNotFoundError to a clean exit-1 message", async () => {
      const deps = buildDeps({
        observeStructure: {
          execute: vi.fn(async () => {
            throw new TenantConfigNotFoundError("t-1");
          }),
        },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["observe", "t-1", "rerun-1"], deps);
      expect(code).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("no wiki.tenant_config row"));
      errorSpy.mockRestore();
    });
  });

  describe("reconcile", () => {
    it("prints the proposal summary when one is created", async () => {
      const deps = buildDeps();
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["reconcile", "t-1"], deps);
      expect(code).toBe(0);
      expect(deps.reconcileStructure.execute).toHaveBeenCalledWith("t-1");
      logSpy.mockRestore();
    });

    it("prints a no-op message when reconcile proposes nothing", async () => {
      const deps = buildDeps({ reconcileStructure: { execute: vi.fn(async () => null) } });
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["reconcile", "t-1"], deps);
      expect(code).toBe(0);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("proposed nothing"));
      logSpy.mockRestore();
    });
  });

  describe("go-live", () => {
    it("calls EvaluateGoLiveReadiness with manualOverride=false by default", async () => {
      const deps = buildDeps();
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["go-live", "t-1"], deps);
      expect(code).toBe(0);
      expect(deps.evaluateGoLiveReadiness.execute).toHaveBeenCalledWith("t-1", { manualOverride: false });
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("activated=true"));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("frontDoorPage=front-door"));
      logSpy.mockRestore();
    });

    it("passes --manual-override through as manualOverride=true — the human-override safety valve's only callable path", async () => {
      const deps = buildDeps();
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      await runWikiAdminCli(["go-live", "t-1", "--manual-override"], deps);
      expect(deps.evaluateGoLiveReadiness.execute).toHaveBeenCalledWith("t-1", { manualOverride: true });
    });
  });

  describe("export-confluence", () => {
    it("requires a tenantId", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["export-confluence"], buildDeps());
      expect(code).toBe(1);
      errorSpy.mockRestore();
    });

    it("delegates to RunConfluenceExport and prints the outcome summary", async () => {
      const deps = buildDeps();
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["export-confluence", "t-1"], deps);
      expect(code).toBe(0);
      expect(deps.runConfluenceExport!.execute).toHaveBeenCalledWith({ tenantId: "t-1" });
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("outcome=completed created=1"));
      logSpy.mockRestore();
    });

    it("treats already_running as a non-error outcome — exit 0", async () => {
      const deps = buildDeps({
        runConfluenceExport: {
          execute: vi.fn(async () => ({ outcome: "already_running" as const, created: 0, updated: 0, skippedVersionConflict: 0, failed: 0 })),
        },
      });
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["export-confluence", "t-1"], deps);
      expect(code).toBe(0);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("outcome=already_running"));
      logSpy.mockRestore();
    });

    it("exits 1 for a run_failed outcome", async () => {
      const deps = buildDeps({
        runConfluenceExport: {
          execute: vi.fn(async () => ({ outcome: "run_failed" as const, created: 0, updated: 0, skippedVersionConflict: 0, failed: 0 })),
        },
      });
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["export-confluence", "t-1"], deps);
      expect(code).toBe(1);
    });

    it("answers a clear error, not a crash, when the feature is disabled (runConfluenceExport undefined)", async () => {
      const deps = buildDeps({ runConfluenceExport: undefined });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const code = await runWikiAdminCli(["export-confluence", "t-1"], deps);
      expect(code).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("WIKI_CONFLUENCE_EXPORT_ENABLED"));
      errorSpy.mockRestore();
    });

    // Plan-audit gap fix (docs/plans/plan-complete-wiki.md "Security review"
    // — admin-only gate correction): pins that `export-confluence` requires
    // no caller-identity/role field to succeed, matching `observe`/
    // `reconcile`'s identical lack of a role check, not a regression waiting
    // to happen. `buildDeps()` above never sets an ability/session/role key
    // for ANY command — this asserts that fact directly (so a future
    // `buildDeps` change adding one wouldn't silently go unnoticed here) and
    // that all three commands still succeed with a tenantId as their only
    // gate beyond feature-flag existence.
    it("requires no caller-identity/role dependency to succeed — gated by tenantId + feature flag only, like observe/reconcile", async () => {
      const deps = buildDeps();
      expect(Object.keys(deps)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/ability|role|casl|session|can$/i)]),
      );

      vi.spyOn(console, "log").mockImplementation(() => undefined);
      expect(await runWikiAdminCli(["export-confluence", "t-1"], deps)).toBe(0);
      expect(await runWikiAdminCli(["observe", "t-1", "rerun-1"], deps)).toBe(0);
      expect(await runWikiAdminCli(["reconcile", "t-1"], deps)).toBe(0);
    });
  });
});

// Regression-safety net ahead of docs/plans/plan-feihoa-indexing-provider.md
// Phase 4, which adds a `case "feihoa":` branch here and states that
// skipping this file would leave it "silently wrong instead of failing
// loudly" once LLM_PROVIDER's type widens. Before that lands, this file's
// existing bedrock/vertex/lm-studio branches had ZERO test coverage — mirrors
// apps/server/src/__tests__/main.test.ts's own `selectRawChatModel` suite so
// a regression to any of the three existing branches is caught the same way
// there, using this file's own CLI-specific defaults/fallback (documented in
// `DEFAULT_BEDROCK_MODEL_ID_FOR_CLI`/`DEFAULT_LM_STUDIO_*_FOR_CLI`).
function llmProviderConfig(overrides: Partial<LlmProviderConfig> = {}): LlmProviderConfig {
  return {
    provider: undefined,
    endpoint: undefined,
    lmStudio: { baseUrl: undefined, model: undefined },
    bedrock: { region: undefined, modelId: undefined },
    vertex: { projectId: undefined, location: undefined, modelId: undefined },
    feihoa: { apiKey: undefined, baseUrl: "https://api.feihoa.com/v1", model: "Qwen3.8-27B-Uncensored" },
    ...overrides,
  };
}

describe("selectRawChatModelForCli", () => {
  it("selects LmStudioChatModel with the CLI's own pinned defaults when provider is undefined", () => {
    const result = selectRawChatModelForCli(llmProviderConfig());

    expect(result.provider).toBe("lm-studio");
    expect(result.host).toBe("http://localhost:1234/v1");
    expect(result.model).toBe("local-model");
  });

  it("uses config.lmStudio.baseUrl/model verbatim when both are set, instead of the CLI's built-in defaults", () => {
    const result = selectRawChatModelForCli(
      llmProviderConfig({ provider: "lm-studio", lmStudio: { baseUrl: "http://custom-host:9999/v1", model: "custom-model-id" } }),
    );

    expect(result.host).toBe("http://custom-host:9999/v1");
    expect(result.model).toBe("custom-model-id");
  });

  it("falls back to the lm-studio branch for an unrecognized provider string", () => {
    const result = selectRawChatModelForCli(llmProviderConfig({ provider: "totally-bogus-provider" as never }));

    expect(result.provider).toBe("lm-studio");
  });

  it("throws the exact BEDROCK_REGION message when provider is bedrock and region is unset", () => {
    expect(() =>
      selectRawChatModelForCli(llmProviderConfig({ provider: "bedrock", bedrock: { region: undefined, modelId: "claude-model" } })),
    ).toThrow("BEDROCK_REGION is required when LLM_PROVIDER=bedrock");
  });

  it("selects BedrockChatModel with the exact region when provider is bedrock and region is set, defaulting modelId to the CLI's own constant when unset", () => {
    const result = selectRawChatModelForCli(llmProviderConfig({ provider: "bedrock", bedrock: { region: "us-east-1", modelId: undefined } }));

    expect(result.provider).toBe("bedrock");
    expect(result.host).toBe("us-east-1");
    expect(result.model).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
  });

  it("throws the exact VERTEX_* message when provider is vertex and any of projectId/location/modelId is unset", () => {
    expect(() =>
      selectRawChatModelForCli(
        llmProviderConfig({ provider: "vertex", vertex: { projectId: undefined, location: "us-central1", modelId: "gemini-x" } }),
      ),
    ).toThrow("VERTEX_PROJECT_ID, VERTEX_LOCATION, and VERTEX_MODEL_ID are all required when LLM_PROVIDER=vertex");
  });

  it("selects VertexChatModel with the exact projectId/location/modelId when all three are set", () => {
    const result = selectRawChatModelForCli(
      llmProviderConfig({ provider: "vertex", vertex: { projectId: "my-project", location: "us-central1", modelId: "gemini-x" } }),
    );

    expect(result.provider).toBe("vertex");
    expect(result.host).toBe("us-central1");
    expect(result.model).toBe("gemini-x");
  });

  // docs/plans/plan-feihoa-indexing-provider.md Phase 4; ADR 0008 — asserts
  // this CLI's own selectRawChatModelForCli handles "feihoa" identically to
  // main.ts's selectRawChatModel, not silently falling through to the
  // "lm-studio" default branch now that "feihoa" is a valid LlmProviderSelector
  // value.
  it("throws the exact FEIHOA_API_KEY message when provider is feihoa and apiKey is unset", () => {
    expect(() =>
      selectRawChatModelForCli(llmProviderConfig({ provider: "feihoa" as never, feihoa: { apiKey: undefined, baseUrl: "https://api.feihoa.com/v1", model: "Qwen3.8-27B-Uncensored" } })),
    ).toThrow("FEIHOA_API_KEY is required when LLM_PROVIDER=feihoa");
  });

  it("selects FeihoaChatModel with the exact baseUrl/model when provider is feihoa and apiKey is set, not silently falling through to lm-studio", () => {
    const result = selectRawChatModelForCli(
      llmProviderConfig({
        provider: "feihoa" as never,
        feihoa: {
          apiKey: "feihoa-secret",
          baseUrl: "https://custom.feihoa.example/v1",
          model: "custom-feihoa-model",
          maxQueueWaitMs: 60000,
          requestTimeoutMs: 5000,
        },
      }),
    );

    expect(result.provider).toBe("feihoa");
    expect(result.host).toBe("https://custom.feihoa.example/v1");
    expect(result.model).toBe("custom-feihoa-model");
  });
});

describe("buildRunConfluenceExport — hybrid x multi-query (plan-workstream-6.md D4/D10)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects INDEXING_HYBRID_RETRIEVAL=true with SEARCH_MULTI_QUERY>0 before building any model", async () => {
    vi.stubEnv("SEARCH_MULTI_QUERY", "2");
    vi.stubEnv("INDEXING_HYBRID_RETRIEVAL", "true");
    await expect(
      buildRunConfluenceExport(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { enabled: true, encryptionKey: Buffer.alloc(32, 1) } as never,
      ),
    ).rejects.toThrow(/SEARCH_MULTI_QUERY > 0 is unsupported with INDEXING_HYBRID_RETRIEVAL=true/);
  });
});

// Source-level pin: buildRunConfluenceExport constructs Search from the shared
// buildSearchTuning(config) (unit-tested in search.config.test.ts), so
// adaptiveRouting/multiQueryRewrites cannot be dropped without a diff here.
// Same for main.ts. (A behavioural test would need the real ONNX embedder.)
describe("Search construction passes the config tuning (plan-workstream-6.md D1/D4)", () => {
  it.each(["../tooling/wiki-admin-cli.ts", "../main.ts"])("%s spreads buildSearchTuning(searchConfig) into Search", (file) => {
    const src = readFileSync(resolve(__dirname, file), "utf8");
    expect(src).toMatch(/new Search\(\{[\s\S]*?\.\.\.buildSearchTuning\(searchConfig\)[\s\S]*?\}\);/);
  });
});
