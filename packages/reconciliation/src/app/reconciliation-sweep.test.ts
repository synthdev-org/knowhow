// Unit tests for ReconciliationSweep (spec-reconciliation.md's main use
// case). Ports faked (rule-testing rule 4 — fakes/mocks only at ports):
// ReconciliationSource (indexing/), ConflictJudge (enrichment/),
// TenantResolver (tenancy/). No real database, no real LLM call, no
// sleep-based waits (rule-testing rule 6) — every scenario drives
// execute() directly and awaits its promise.

import { describe, expect, it, vi } from "vitest";

import type { ConflictJudge, ConflictJudgment } from "@knowhow/enrichment";
import type { FactWithContent, ReconciliationSource } from "@knowhow/indexing";
import type { TenantResolver, TenantResolution } from "@knowhow/tenancy";

import { ReconciliationSweep, type ReconciliationSweepDeps } from "./reconciliation-sweep.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function fact(id: string, overrides: Partial<FactWithContent["context"]> = {}): FactWithContent {
  return {
    id,
    content: `content of ${id}`,
    context: {
      scopes: ["global"],
      assertedAt: "2026-01-01T00:00:00.000Z",
      effectiveFrom: null,
      effectiveUntil: null,
      recurrence: null,
      epistemicStatus: "stated",
      trustTier: 1,
      sensitivity: "public",
      environment: null,
      region: null,
      components: [],
      ...overrides,
    },
  };
}

interface FakeSourceConfig {
  seedIds: string[];
  candidatesBySeed: Record<string, Array<{ factId: string; similarity: number; fanIn: number }>>;
  facts: Record<string, FactWithContent>;
  narrowFactScopeShouldReject?: (factId: string) => boolean;
  /** Defaults to `false` for every pair — matching a corpus with no prior
   * flags, the common case for these tests. */
  hasPriorConflictFlag?: (factAId: string, factBId: string) => boolean;
  findConflictCandidatesShouldThrow?: (seedId: string) => boolean;
  hasPriorConflictFlagShouldThrow?: (factAId: string, factBId: string) => boolean;
  recordSupersessionShouldThrow?: boolean;
}

interface FakeSourceCalls {
  listFactIds: number;
  findConflictCandidates: string[];
  getFactWithContent: string[];
  hasPriorConflictFlag: Array<{ factAId: string; factBId: string }>;
  recordSupersession: Array<{ tenantId: string; supersedingId: string; supersededId: string; reasoning: string }>;
  narrowFactScope: Array<{ tenantId: string; factId: string; peerFactId: string; newScopes: string[]; reasoning: string }>;
  flagConflict: Array<{ tenantId: string; factAId: string; factBId: string; reasoning: string }>;
}

function fakeReconciliationSource(config: FakeSourceConfig): { source: ReconciliationSource; calls: FakeSourceCalls } {
  const calls: FakeSourceCalls = {
    listFactIds: 0,
    findConflictCandidates: [],
    getFactWithContent: [],
    hasPriorConflictFlag: [],
    recordSupersession: [],
    narrowFactScope: [],
    flagConflict: [],
  };

  const source: ReconciliationSource = {
    listFactIds: async () => {
      calls.listFactIds += 1;
      return { items: config.seedIds };
    },
    findConflictCandidates: async (req) => {
      calls.findConflictCandidates.push(req.factId);
      if (config.findConflictCandidatesShouldThrow?.(req.factId)) {
        throw new Error(`findConflictCandidates failed for seed ${req.factId}`);
      }
      return config.candidatesBySeed[req.factId] ?? [];
    },
    getFactWithContent: async (req) => {
      calls.getFactWithContent.push(req.factId);
      return config.facts[req.factId] ?? null;
    },
    hasPriorConflictFlag: async (req) => {
      calls.hasPriorConflictFlag.push({ factAId: req.factAId, factBId: req.factBId });
      if (config.hasPriorConflictFlagShouldThrow?.(req.factAId, req.factBId)) {
        throw new Error(`hasPriorConflictFlag failed for ${req.factAId}/${req.factBId}`);
      }
      return config.hasPriorConflictFlag?.(req.factAId, req.factBId) ?? false;
    },
    recordSupersession: async (req) => {
      calls.recordSupersession.push(req);
      if (config.recordSupersessionShouldThrow) {
        throw new Error("recordSupersession failed unexpectedly");
      }
    },
    narrowFactScope: async (req) => {
      calls.narrowFactScope.push(req);
      if (config.narrowFactScopeShouldReject?.(req.factId)) {
        throw new Error(`narrow-only rejection for ${req.factId}`);
      }
    },
    flagConflict: async (req) => {
      calls.flagConflict.push(req);
    },
  };

  return { source, calls };
}

function fakeConflictJudge(
  impl: (req: { tenantId: string; factA: { id: string }; factB: { id: string } }) => ConflictJudgment | Promise<ConflictJudgment>,
): { judge: ConflictJudge; callCount: () => number } {
  let callCount = 0;
  const judge: ConflictJudge = {
    judgeConflict: async (req) => {
      callCount += 1;
      return impl(req);
    },
  };
  return { judge, callCount: () => callCount };
}

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

function baseDeps(overrides: Partial<ReconciliationSweepDeps> = {}): Omit<
  ReconciliationSweepDeps,
  "reconciliationSource" | "conflictJudge" | "tenantResolver"
> {
  return {
    maxJudgmentsPerRun: 10,
    preFilterThreshold: 0, // 0 accepts every candidate — pre-filter scoring itself is tested separately
    findCandidatesLimit: 10,
    listFactIdsPageSize: 10,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ReconciliationSweep — tenant usability", () => {
  it("short-circuits with zero port calls when the tenant does not resolve ok", async () => {
    const { source, calls } = fakeReconciliationSource({ seedIds: ["seed-1"], candidatesBySeed: {}, facts: {} });
    const { judge, callCount } = fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "x" }));

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: false, reason: "suspended" }),
    });

    const summary = await sweep.execute("tenant-1");

    expect(calls.listFactIds).toBe(0);
    expect(calls.findConflictCandidates).toEqual([]);
    expect(callCount()).toBe(0);
    expect(summary.candidatesGenerated).toBe(0);
    expect(summary.judgmentsRun).toBe(0);
    // durationMs must be Date.now() - startedAtMs (a small elapsed value),
    // not Date.now() + startedAtMs (an astronomically large epoch sum).
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
    expect(summary.durationMs).toBeLessThan(5000);
  });
});

describe("ReconciliationSweep — happy path per disposition", () => {
  it("supersede: calls recordSupersession with the losing fact as superseded", async () => {
    const facts = { "seed-1": fact("seed-1"), "cand-1": fact("cand-1") };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
    });
    const { judge } = fakeConflictJudge(() => ({
      disposition: "supersede",
      supersedingId: "seed-1",
      reasoning: "seed-1 is the current policy",
    }));

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    const summary = await sweep.execute("tenant-1");

    expect(calls.recordSupersession).toEqual([
      { tenantId: "tenant-1", supersedingId: "seed-1", supersededId: "cand-1", reasoning: "seed-1 is the current policy" },
    ]);
    expect(calls.narrowFactScope).toEqual([]);
    expect(calls.flagConflict).toEqual([]);
    expect(summary.dispositionCounts.supersede).toBe(1);
    expect(summary.judgmentsRun).toBe(1);
    expect(summary.judgeFailures).toBe(0);
    // Success-path durationMs must be Date.now() - startedAtMs (a small
    // elapsed value), not Date.now() + startedAtMs.
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
    expect(summary.durationMs).toBeLessThan(5000);
  });

  it("split_scope: calls narrowFactScope for every scopeNarrowing entry", async () => {
    const facts = { "seed-1": fact("seed-1"), "cand-1": fact("cand-1") };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
    });
    const { judge } = fakeConflictJudge(() => ({
      disposition: "split_scope",
      scopeNarrowing: [{ factId: "cand-1", newScopes: ["region:eu"] }],
      reasoning: "true in different regions",
    }));

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    const summary = await sweep.execute("tenant-1");

    expect(calls.narrowFactScope).toEqual([
      {
        tenantId: "tenant-1",
        factId: "cand-1",
        peerFactId: "seed-1",
        newScopes: ["region:eu"],
        reasoning: "true in different regions",
      },
    ]);
    expect(calls.recordSupersession).toEqual([]);
    expect(calls.flagConflict).toEqual([]);
    expect(summary.dispositionCounts.split_scope).toBe(1);
    expect(summary.judgeFailures).toBe(0);
  });

  it("split_scope: passes the SEED fact id as peerFactId when the narrowed fact is the candidate, and vice versa", async () => {
    const facts = { "seed-1": fact("seed-1"), "cand-1": fact("cand-1") };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
    });
    const { judge } = fakeConflictJudge(() => ({
      disposition: "split_scope",
      // narrows the SEED fact this time, not the candidate — peerFactId
      // should flip to the candidate accordingly.
      scopeNarrowing: [{ factId: "seed-1", newScopes: ["region:eu"] }],
      reasoning: "true in different regions",
    }));

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    await sweep.execute("tenant-1");

    expect(calls.narrowFactScope).toEqual([
      {
        tenantId: "tenant-1",
        factId: "seed-1",
        peerFactId: "cand-1",
        newScopes: ["region:eu"],
        reasoning: "true in different regions",
      },
    ]);
  });

  it("unresolved: calls flagConflict with both fact ids", async () => {
    const facts = { "seed-1": fact("seed-1"), "cand-1": fact("cand-1") };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
    });
    const { judge } = fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "insufficient evidence" }));

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    const summary = await sweep.execute("tenant-1");

    expect(calls.flagConflict).toEqual([
      { tenantId: "tenant-1", factAId: "seed-1", factBId: "cand-1", reasoning: "insufficient evidence" },
    ]);
    expect(calls.recordSupersession).toEqual([]);
    expect(calls.narrowFactScope).toEqual([]);
    expect(summary.dispositionCounts.unresolved).toBe(1);
  });
});

describe("ReconciliationSweep — prior-flag pre-filter signal (acceptance criterion 6)", () => {
  it("queries hasPriorConflictFlag per candidate and its result changes whether the threshold is met", async () => {
    // similarity: 0, fanIn: 0, effectiveUntil set (age component: 0),
    // trustTier: 1 (trust component: 0) — every score component is 0
    // EXCEPT the prior-flag one (weight 0.1). A threshold of 0.1 therefore
    // only passes when hasPriorConflictFlag returns true.
    const facts = {
      "seed-1": fact("seed-1"),
      "cand-1": fact("cand-1", { effectiveUntil: "2099-01-01T00:00:00.000Z", trustTier: 1 }),
    };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0, fanIn: 0 }] },
      facts,
      hasPriorConflictFlag: () => true,
    });
    const { judge, callCount } = fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "x" }));

    const sweep = new ReconciliationSweep({
      ...baseDeps({ preFilterThreshold: 0.1 }),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    const summary = await sweep.execute("tenant-1");

    expect(calls.hasPriorConflictFlag).toEqual([{ factAId: "seed-1", factBId: "cand-1" }]);
    expect(summary.candidatesAboveThreshold).toBe(1);
    expect(callCount()).toBe(1);
  });

  it("the same candidate is filtered out below threshold when hasPriorConflictFlag returns false", async () => {
    const facts = {
      "seed-1": fact("seed-1"),
      "cand-1": fact("cand-1", { effectiveUntil: "2099-01-01T00:00:00.000Z", trustTier: 1 }),
    };
    const { source } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0, fanIn: 0 }] },
      facts,
      hasPriorConflictFlag: () => false,
    });
    const { judge, callCount } = fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "x" }));

    const sweep = new ReconciliationSweep({
      ...baseDeps({ preFilterThreshold: 0.1 }),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    const summary = await sweep.execute("tenant-1");

    expect(summary.candidatesAboveThreshold).toBe(0);
    expect(callCount()).toBe(0);
  });
});

describe("ReconciliationSweep — resilience", () => {
  it("judgeConflict throwing for one pair does not stop the sweep from processing the next pair", async () => {
    const facts = {
      "seed-1": fact("seed-1"),
      "cand-1": fact("cand-1"),
      "seed-2": fact("seed-2"),
      "cand-2": fact("cand-2"),
    };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1", "seed-2"],
      candidatesBySeed: {
        "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }],
        "seed-2": [{ factId: "cand-2", similarity: 0.9, fanIn: 2 }],
      },
      facts,
    });
    const { judge, callCount } = fakeConflictJudge((req) => {
      if (req.factA.id === "seed-1") {
        throw new Error("provider timeout");
      }
      return { disposition: "unresolved", reasoning: "insufficient evidence" };
    });
    const degradeEvents: Array<{ stage: string; tenantId: string; seedId?: string; candidateId?: string }> = [];

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
      onDegrade: (event) => {
        degradeEvents.push({ stage: event.stage, tenantId: event.tenantId, seedId: event.seedId, candidateId: event.candidateId });
      },
    });

    const summary = await sweep.execute("tenant-1");

    expect(callCount()).toBe(2);
    expect(summary.judgmentsRun).toBe(2);
    expect(summary.judgeFailures).toBe(1);
    expect(calls.flagConflict).toEqual([
      { tenantId: "tenant-1", factAId: "seed-2", factBId: "cand-2", reasoning: "insufficient evidence" },
    ]);
    // Exact degrade-event shape — proves the failure was correctly
    // classified as "judge-call", not just "something failed somewhere".
    expect(degradeEvents).toEqual([
      { stage: "judge-call", tenantId: "tenant-1", seedId: "seed-1", candidateId: "cand-1" },
    ]);
  });

  it("caps the number of ConflictJudge calls at maxJudgmentsPerRun", async () => {
    const seedIds = ["seed-1", "seed-2", "seed-3"];
    const facts: Record<string, FactWithContent> = {};
    const candidatesBySeed: FakeSourceConfig["candidatesBySeed"] = {};
    for (const seedId of seedIds) {
      const candidateId = `cand-${seedId}`;
      facts[seedId] = fact(seedId);
      facts[candidateId] = fact(candidateId);
      candidatesBySeed[seedId] = [{ factId: candidateId, similarity: 0.9, fanIn: 2 }];
    }

    const { source } = fakeReconciliationSource({ seedIds, candidatesBySeed, facts });
    const { judge, callCount } = fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "x" }));

    const sweep = new ReconciliationSweep({
      ...baseDeps({ maxJudgmentsPerRun: 2 }),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    const summary = await sweep.execute("tenant-1");

    expect(callCount()).toBe(2);
    expect(summary.judgmentsRun).toBe(2);
    expect(summary.candidatesAboveThreshold).toBe(3);
    // candidatesGenerated accumulates with += across seeds (3 seeds, 1
    // candidate each) — not -= (which would leave it at -3).
    expect(summary.candidatesGenerated).toBe(3);
  });

  it("a validateJudgment rejection increments judgeFailures and skips the write", async () => {
    const facts = { "seed-1": fact("seed-1"), "cand-1": fact("cand-1") };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
    });
    // Missing supersedingId — malformed for disposition "supersede".
    const { judge } = fakeConflictJudge(
      () => ({ disposition: "supersede", reasoning: "malformed" }) as unknown as ConflictJudgment,
    );
    const degradeEvents: Array<{ stage: string; message: string }> = [];

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
      onDegrade: (event) => {
        degradeEvents.push({ stage: event.stage, message: (event.error as Error).message });
      },
    });

    const summary = await sweep.execute("tenant-1");

    expect(summary.judgeFailures).toBe(1);
    expect(calls.recordSupersession).toEqual([]);
    expect(summary.dispositionCounts.supersede).toBe(0);
    expect(degradeEvents).toEqual([
      {
        stage: "judgment-validation",
        message: 'supersedingId must be a non-empty string when disposition is "supersede"',
      },
    ]);
  });

  it("a supersedingId naming neither fact of the judged pair (hallucinated id) is rejected, never written", async () => {
    const facts = { "seed-1": fact("seed-1"), "cand-1": fact("cand-1") };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
    });
    // A well-formed but unrelated id — neither the seed nor the candidate of
    // this judged pair. Without pair-membership validation this would have
    // been written straight to recordSupersession, silently marking seed-1
    // as superseded by a fact it was never actually judged against.
    const { judge } = fakeConflictJudge(() => ({
      disposition: "supersede",
      supersedingId: "fact-from-a-different-pair",
      reasoning: "hallucinated",
    }));
    const degradeEvents: Array<{ stage: string; message: string }> = [];

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
      onDegrade: (event) => {
        degradeEvents.push({ stage: event.stage, message: (event.error as Error).message });
      },
    });

    const summary = await sweep.execute("tenant-1");

    expect(summary.judgeFailures).toBe(1);
    expect(calls.recordSupersession).toEqual([]);
    expect(summary.dispositionCounts.supersede).toBe(0);
    expect(degradeEvents).toEqual([
      {
        stage: "judgment-validation",
        message: 'supersedingId must be one of the judged pair\'s fact ids (got "fact-from-a-different-pair")',
      },
    ]);
  });

  it("a narrowFactScope rejection increments judgeFailures rather than aborting the sweep", async () => {
    const facts = { "seed-1": fact("seed-1"), "cand-1": fact("cand-1"), "cand-2": fact("cand-2") };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
      narrowFactScopeShouldReject: (factId) => factId === "cand-1",
    });
    const { judge } = fakeConflictJudge(() => ({
      disposition: "split_scope",
      scopeNarrowing: [{ factId: "cand-1", newScopes: ["region:eu", "region:us"] }], // rejected — not a subset per the fake
      reasoning: "attempted widening",
    }));
    const degradeEvents: Array<{ stage: string; candidateId?: string }> = [];

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
      onDegrade: (event) => {
        degradeEvents.push({ stage: event.stage, candidateId: event.candidateId });
      },
    });

    const summary = await sweep.execute("tenant-1");

    expect(calls.narrowFactScope).toHaveLength(1);
    expect(summary.judgeFailures).toBe(1);
    expect(summary.dispositionCounts.split_scope).toBe(1); // the judgment itself was still a valid split_scope disposition
    expect(degradeEvents).toEqual([{ stage: "narrow-scope", candidateId: "cand-1" }]);
  });

  it("supersedingId can name the CANDIDATE fact — supersededId then correctly resolves to the seed", async () => {
    const facts = { "seed-1": fact("seed-1"), "cand-1": fact("cand-1") };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
    });
    const { judge } = fakeConflictJudge(() => ({
      disposition: "supersede",
      supersedingId: "cand-1", // the CANDIDATE supersedes the seed this time
      reasoning: "cand-1 is the more recent statement",
    }));

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    await sweep.execute("tenant-1");

    expect(calls.recordSupersession).toEqual([
      { tenantId: "tenant-1", supersedingId: "cand-1", supersededId: "seed-1", reasoning: "cand-1 is the more recent statement" },
    ]);
  });

  it("passes the full fact context (not just id) through to ConflictJudge for both facts", async () => {
    const seedFact = fact("seed-1", { scopes: ["team:platform"], trustTier: 3, sensitivity: "confidential" });
    const candFact = fact("cand-1", { scopes: ["team:mobile"], trustTier: 2, sensitivity: "internal" });
    const facts = { "seed-1": seedFact, "cand-1": candFact };
    const { source } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
    });
    let capturedFactA: unknown;
    let capturedFactB: unknown;
    const { judge } = fakeConflictJudge((req) => {
      capturedFactA = req.factA;
      capturedFactB = req.factB;
      return { disposition: "unresolved", reasoning: "x" };
    });

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    await sweep.execute("tenant-1");

    expect(capturedFactA).toEqual({
      id: "seed-1",
      content: "content of seed-1",
      context: {
        scopes: ["team:platform"],
        assertedAt: "2026-01-01T00:00:00.000Z",
        epistemicStatus: "stated",
        trustTier: 3,
        sensitivity: "confidential",
      },
    });
    expect(capturedFactB).toEqual({
      id: "cand-1",
      content: "content of cand-1",
      context: {
        scopes: ["team:mobile"],
        assertedAt: "2026-01-01T00:00:00.000Z",
        epistemicStatus: "stated",
        trustTier: 2,
        sensitivity: "internal",
      },
    });
  });

  it("the fact-context signals actually passed to the pre-filter score (not an empty object)", async () => {
    // similarity 0, fanIn 0, effectiveUntil set (age component: 0) — every
    // component is 0 EXCEPT trust-tier (weight 0.15). Real trustTier: 3
    // contributes 0.15 (>= threshold); an emptied fact-signals object would
    // make trustTier undefined -> NaN -> clamp to 0 -> below threshold.
    const facts = {
      "seed-1": fact("seed-1"),
      "cand-1": fact("cand-1", { effectiveUntil: "2099-01-01T00:00:00.000Z", trustTier: 3 }),
    };
    const { source } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0, fanIn: 0 }] },
      facts,
    });
    const { judge, callCount } = fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "x" }));

    const sweep = new ReconciliationSweep({
      ...baseDeps({ preFilterThreshold: 0.1 }),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    const summary = await sweep.execute("tenant-1");

    expect(summary.candidatesAboveThreshold).toBe(1);
    expect(callCount()).toBe(1);
  });

  it("candidateFact === null (deleted mid-sweep) is a clean skip — no candidate-scoring degrade event, no crash", async () => {
    const facts = { "seed-1": fact("seed-1") }; // "cand-1" deliberately absent
    const { source } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
    });
    const { judge, callCount } = fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "x" }));
    const degradeEvents: Array<{ stage: string }> = [];

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
      onDegrade: (event) => degradeEvents.push({ stage: event.stage }),
    });

    await sweep.execute("tenant-1");

    expect(callCount()).toBe(0);
    // A null candidateFact must hit the explicit `continue`, not fall through
    // to `candidateFact.context...` and get caught as a candidate-scoring
    // failure one line later — that would still "not crash" but is a
    // different (wrong) code path.
    expect(degradeEvents).toEqual([]);
  });

  it("seedFact === null (deleted mid-sweep) is skipped without throwing, never calling ConflictJudge", async () => {
    const facts = { "cand-1": fact("cand-1") }; // "seed-1" deliberately absent
    const { source } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
    });
    const { judge, callCount } = fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "x" }));

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    const summary = await sweep.execute("tenant-1");

    expect(callCount()).toBe(0);
    expect(summary.judgmentsRun).toBe(0);
  });

  it("caches the seed fact fetch — two candidates sharing one seed only call getFactWithContent for that seed once", async () => {
    const facts = { "seed-1": fact("seed-1"), "cand-1": fact("cand-1"), "cand-2": fact("cand-2") };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: {
        "seed-1": [
          { factId: "cand-1", similarity: 0.9, fanIn: 2 },
          { factId: "cand-2", similarity: 0.9, fanIn: 2 },
        ],
      },
      facts,
    });
    const { judge } = fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "x" }));

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    await sweep.execute("tenant-1");

    // The scoring loop (step 3) never fetches the SEED's own content, only
    // each candidate's — so every "seed-1" fetch comes from judgeAndDispatch
    // (step 5) alone. With the cache actually hit, that's exactly ONE fetch
    // shared across both candidates; without it (cache bypassed), it would
    // be TWO (one per candidate).
    const seedFetches = calls.getFactWithContent.filter((id) => id === "seed-1").length;
    expect(seedFetches).toBe(1);
  });

  it("orders judgments by score descending — the highest-scored candidate is judged first when the cap excludes a lower-scored one", async () => {
    const facts = {
      "seed-1": fact("seed-1"),
      "cand-low": fact("cand-low"),
      "seed-2": fact("seed-2"),
      "cand-high": fact("cand-high"),
    };
    const { source } = fakeReconciliationSource({
      seedIds: ["seed-1", "seed-2"],
      candidatesBySeed: {
        "seed-1": [{ factId: "cand-low", similarity: 0.1, fanIn: 0 }],
        "seed-2": [{ factId: "cand-high", similarity: 0.9, fanIn: 0 }],
      },
      facts,
    });
    const judgedFactAIds: string[] = [];
    const { judge } = fakeConflictJudge((req) => {
      judgedFactAIds.push(req.factA.id);
      return { disposition: "unresolved", reasoning: "x" };
    });

    const sweep = new ReconciliationSweep({
      ...baseDeps({ maxJudgmentsPerRun: 1, preFilterThreshold: 0 }),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
    });

    await sweep.execute("tenant-1");

    // Only ONE judgment fits under the cap — it must be the higher-scored
    // pair (seed-2/cand-high, similarity 0.9), not seed-1/cand-low (0.1).
    expect(judgedFactAIds).toEqual(["seed-2"]);
  });

  it("findConflictCandidates throwing for one seed does not stop the sweep from processing the next seed", async () => {
    const facts = { "seed-1": fact("seed-1"), "seed-2": fact("seed-2"), "cand-2": fact("cand-2") };
    const { source, calls } = fakeReconciliationSource({
      seedIds: ["seed-1", "seed-2"],
      candidatesBySeed: { "seed-2": [{ factId: "cand-2", similarity: 0.9, fanIn: 2 }] },
      facts,
      findConflictCandidatesShouldThrow: (seedId) => seedId === "seed-1",
    });
    const degradeEvents: Array<{ stage: string; seedId?: string }> = [];

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "x" })).judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
      onDegrade: (event) => degradeEvents.push({ stage: event.stage, seedId: event.seedId }),
    });

    const summary = await sweep.execute("tenant-1");

    expect(calls.findConflictCandidates).toEqual(["seed-1", "seed-2"]);
    expect(summary.dispositionCounts.unresolved).toBe(1); // seed-2's pair still processed
    expect(degradeEvents).toEqual([{ stage: "candidate-generation", seedId: "seed-1" }]);
  });

  it("hasPriorConflictFlag throwing for one candidate degrades that candidate without stopping the rest", async () => {
    const facts = { "seed-1": fact("seed-1"), "cand-1": fact("cand-1"), "cand-2": fact("cand-2") };
    const { source } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: {
        "seed-1": [
          { factId: "cand-1", similarity: 0.9, fanIn: 2 },
          { factId: "cand-2", similarity: 0.9, fanIn: 2 },
        ],
      },
      facts,
      hasPriorConflictFlagShouldThrow: (_a, b) => b === "cand-1",
    });
    const degradeEvents: Array<{ stage: string; candidateId?: string }> = [];

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "x" })).judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
      onDegrade: (event) => degradeEvents.push({ stage: event.stage, candidateId: event.candidateId }),
    });

    const summary = await sweep.execute("tenant-1");

    // cand-1's scoring failed and was skipped; cand-2 still made it through.
    expect(summary.candidatesAboveThreshold).toBe(1);
    expect(degradeEvents).toEqual([{ stage: "candidate-scoring", candidateId: "cand-1" }]);
  });

  it("an unanticipated error from a dispatch write (e.g. recordSupersession itself throwing) degrades that pair via the outer pair-processing catch", async () => {
    const facts = { "seed-1": fact("seed-1"), "cand-1": fact("cand-1") };
    const { source } = fakeReconciliationSource({
      seedIds: ["seed-1"],
      candidatesBySeed: { "seed-1": [{ factId: "cand-1", similarity: 0.9, fanIn: 2 }] },
      facts,
      recordSupersessionShouldThrow: true,
    });
    const { judge } = fakeConflictJudge(() => ({
      disposition: "supersede",
      supersedingId: "seed-1",
      reasoning: "x",
    }));
    const degradeEvents: Array<{ stage: string; candidateId?: string }> = [];

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
      onDegrade: (event) => degradeEvents.push({ stage: event.stage, candidateId: event.candidateId }),
    });

    await expect(sweep.execute("tenant-1")).resolves.toBeDefined();

    expect(degradeEvents).toEqual([{ stage: "pair-processing", candidateId: "cand-1" }]);
  });

  it("with no onDegrade override, a degrade event falls through to the default console.warn-based handler without crashing", async () => {
    const facts = { "seed-1": fact("seed-1"), "seed-2": fact("seed-2"), "cand-2": fact("cand-2") };
    const { source } = fakeReconciliationSource({
      seedIds: ["seed-1", "seed-2"],
      candidatesBySeed: { "seed-2": [{ factId: "cand-2", similarity: 0.9, fanIn: 2 }] },
      facts,
      findConflictCandidatesShouldThrow: (seedId) => seedId === "seed-1",
    });
    const { judge } = fakeConflictJudge(() => ({ disposition: "unresolved", reasoning: "x" }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const sweep = new ReconciliationSweep({
      ...baseDeps(),
      reconciliationSource: source,
      conflictJudge: judge,
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
      // onDegrade deliberately omitted — exercises defaultOnDegrade.
    });

    const summary = await sweep.execute("tenant-1");

    expect(summary.dispositionCounts.unresolved).toBe(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    // Exact message: no candidateId on this event, so the candidate= clause
    // must be omitted entirely — not replaced with filler text.
    expect(warnSpy.mock.calls[0]![0]).toBe(
      'reconciliation/: sweep degraded at stage "candidate-generation" (tenant=tenant-1, seed=seed-1) — will retry next sweep',
    );
    warnSpy.mockRestore();
  });
});
