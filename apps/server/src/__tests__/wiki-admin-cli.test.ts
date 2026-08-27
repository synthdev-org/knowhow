// Unit coverage for ../tooling/wiki-admin-cli.ts's dispatch logic
// (`runWikiAdminCli`) — the plan-compliance gap-fix's actual new logic
// (rule-testing rule 1). Every dependency is a hand-rolled fake satisfying
// `WikiAdminCliDeps` (rule-testing rule 4 — fakes/mocks only at ports); no
// Postgres, no `pg` mock, no other `@knowhow/*` package construction —
// `buildDeps()` (the real wiring) is intentionally out of this file's scope,
// same status as run-migrations-cli.ts/lint-schema-rls.ts's own thin,
// not-independently-unit-tested `pg` wiring.

import { describe, expect, it, vi } from "vitest";

import {
  ProposalNotFoundError,
  ProposalNotPendingError,
  TenantConfigNotFoundError,
  type StructureChangeProposalRecord,
  type StructureObservationRecord,
} from "@knowhow/wiki";

import { runWikiAdminCli, type WikiAdminCliDeps } from "../tooling/wiki-admin-cli.js";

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
