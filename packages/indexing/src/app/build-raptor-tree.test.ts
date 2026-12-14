// Unit tests for BuildRaptorTree's ORCHESTRATION logic (plan-phase-5.md
// "Layer 3 — RAPTOR summaries" testing requirements: "test that
// BuildRaptorTree correctly assembles clusters into summaries, recurses
// across levels, and stops at the count/level-3 conditions" — the real
// UMAP/GMM math is NOT exercised here (see domain/clustering/*.test.ts and
// adapters/raptor/umap-gmm-cluster-engine.test.ts for that), only a faked
// `ClusterEngine`/`RaptorStore`/`Enricher`/`Embedder` (rule-testing rule 4 —
// fakes at ports). Driven SYNCHRONOUSLY — `execute()` is awaited directly,
// no timers/scheduler involved (rule-testing rule 6).

import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import { describe, expect, it, vi } from "vitest";

import type { RaptorMember } from "../domain/dtos.js";
import type { ClusterEngine, RaptorStore } from "../domain/ports.js";
import { BuildRaptorTree, type BuildRaptorTreeDeps } from "./build-raptor-tree.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

function member(id: string, sensitivity: RaptorMember["sensitivity"] = "internal", chunkIds = [id]): RaptorMember {
  return { id, content: `content of ${id}`, embedding: [0.1, 0.2], sensitivity, chunkIds };
}

function fakeEnricher(summarizeCluster: Enricher["summarizeCluster"]): Enricher {
  return {
    enrichChunk: vi.fn(),
    extractPropositions: vi.fn(),
    summarizeCluster: vi.fn(summarizeCluster),
    extractEntities: vi.fn(),
    summarizeCommunity: vi.fn(),
  } as unknown as Enricher;
}

function fakeEmbedder(): Embedder {
  return { embed: vi.fn(async () => [0.5, 0.5]), dimensions: 2, model: "fake-embedder" };
}

/** Every field defaults to a `vi.fn()` so callers can hold onto whichever
 * mock they need to assert on directly, without a cast. */
function fakeRaptorStore(overrides: Partial<RaptorStore> = {}): RaptorStore {
  return {
    loadChunkVectors: overrides.loadChunkVectors ?? vi.fn(async () => [] as RaptorMember[]),
    loadSummaryVectors: overrides.loadSummaryVectors ?? vi.fn(async () => [] as RaptorMember[]),
    saveSummary: overrides.saveSummary ?? vi.fn(async () => "new-summary-id"),
    clearSummaries: overrides.clearSummaries ?? vi.fn(async () => undefined),
    countPolicyExcludedChunks: overrides.countPolicyExcludedChunks ?? vi.fn(async () => 0),
  };
}

function makeClusterEngine(cluster: ClusterEngine["cluster"]): ClusterEngine {
  return { cluster: vi.fn(cluster) };
}

function makeDeps(overrides: Partial<BuildRaptorTreeDeps> = {}): BuildRaptorTreeDeps {
  return {
    raptorStore: overrides.raptorStore ?? fakeRaptorStore(),
    clusterEngine: overrides.clusterEngine ?? makeClusterEngine(async () => []),
    enricher: overrides.enricher ?? fakeEnricher(async () => "a cluster summary"),
    embedder: overrides.embedder ?? fakeEmbedder(),
    onClusterFailure: overrides.onClusterFailure,
    onExcludedByPolicy: overrides.onExcludedByPolicy,
  };
}

describe("BuildRaptorTree.execute — empty corpus", () => {
  it("returns an empty result and never calls the cluster engine when there are no chunks", async () => {
    const clusterEngine = makeClusterEngine(async () => []);
    const tree = new BuildRaptorTree(makeDeps({ clusterEngine }));

    const result = await tree.execute(TENANT_ID);

    expect(result).toEqual({ levelsBuilt: [], summariesCreated: 0 });
    expect(clusterEngine.cluster).not.toHaveBeenCalled();
  });

  it("still clears the tenant's prior-run summaries even when this run builds nothing", async () => {
    const raptorStore = fakeRaptorStore();
    const tree = new BuildRaptorTree(makeDeps({ raptorStore }));

    await tree.execute(TENANT_ID);

    expect(raptorStore.clearSummaries).toHaveBeenCalledWith(TENANT_ID);
  });
});

describe("BuildRaptorTree.execute — sensitivity derivation (plan-workstream-4 Security review)", () => {
  it("derives a level-2 summary's sensitivity as the max over its member summaries, so one confidential member hides the parent", async () => {
    const level0 = Array.from({ length: 12 }, (_, i) => member(`c${i}`, "public"));
    const level0Clusters = Array.from({ length: 10 }, (_, i) => [i]); // 10 clusters -> recurse
    const level1 = [member("s1", "public", ["c0"]), member("s2", "public", ["c1"]), member("s3", "confidential", ["c2"])];
    const saved: Array<{ level: number; sensitivity: string }> = [];
    const raptorStore = fakeRaptorStore({
      loadChunkVectors: vi.fn(async () => level0),
      loadSummaryVectors: vi.fn(async (_t: string, prior: number) => (prior === 0 ? level1 : [])),
      saveSummary: vi.fn(async (_t: string, w: { level: number; sensitivity: string }) => {
        saved.push({ level: w.level, sensitivity: w.sensitivity });
        return "id";
      }),
    });
    let call = 0;
    const clusterEngine = makeClusterEngine(async () => (call++ === 0 ? level0Clusters : [[0, 1, 2]]));

    await new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine })).execute(TENANT_ID);

    expect(saved.filter((w) => w.level === 0).every((w) => w.sensitivity === "public")).toBe(true);
    expect(saved.find((w) => w.level === 1)?.sensitivity).toBe("confidential");
  });
});

describe("BuildRaptorTree.execute — re-run safety (plan-compliance fix)", () => {
  it("clears the tenant's prior-run summaries BEFORE rebuilding, so a repeated run converges instead of accumulating", async () => {
    const members = [member("c1"), member("c2")];
    const calls: string[] = [];
    const clearSummaries = vi.fn(async () => {
      calls.push("clear");
    });
    const saveSummary = vi.fn(async () => {
      calls.push("save");
      return "id";
    });
    const raptorStore = fakeRaptorStore({
      loadChunkVectors: vi.fn(async () => members),
      saveSummary,
      clearSummaries,
    });
    const clusterEngine = makeClusterEngine(async () => [[0, 1]]);

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine }));
    await tree.execute(TENANT_ID);

    expect(calls).toEqual(["clear", "save"]);
    expect(clearSummaries).toHaveBeenCalledWith(TENANT_ID);
  });
});

describe("BuildRaptorTree.execute — single level, stops when cluster count < 10", () => {
  it("builds one summary per cluster from level-0 chunk vectors and stops recursing", async () => {
    const members = [member("c1"), member("c2"), member("c3")];
    const saveSummary = vi.fn(async () => "id");
    const loadSummaryVectors = vi.fn(async () => [] as RaptorMember[]);
    const raptorStore = fakeRaptorStore({
      loadChunkVectors: vi.fn(async () => members),
      loadSummaryVectors,
      saveSummary,
    });
    const clusterEngine = makeClusterEngine(async () => [
      [0, 1],
      [2],
    ]); // 2 clusters, < 10 -> stop after level 0
    const enricher = fakeEnricher(async () => "level 0 summary");

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine, enricher }));
    const result = await tree.execute(TENANT_ID);

    expect(result).toEqual({ levelsBuilt: [0], summariesCreated: 2 });
    expect(saveSummary).toHaveBeenCalledTimes(2);
    expect(loadSummaryVectors).not.toHaveBeenCalled();
  });

  it("passes the cluster's member texts to summarizeCluster and persists the returned content", async () => {
    const members = [member("c1"), member("c2")];
    const saveSummary = vi.fn(async () => "id");
    const raptorStore = fakeRaptorStore({ loadChunkVectors: vi.fn(async () => members), saveSummary });
    const clusterEngine = makeClusterEngine(async () => [[0, 1]]);
    const summarizeCluster = vi.fn(async () => "synthesized summary");
    const enricher = fakeEnricher(summarizeCluster);

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine, enricher }));
    await tree.execute(TENANT_ID);

    expect(summarizeCluster).toHaveBeenCalledWith(["content of c1", "content of c2"], TENANT_ID);
    expect(saveSummary).toHaveBeenCalledWith(
      TENANT_ID,
      expect.objectContaining({ level: 0, content: "synthesized summary" }),
    );
  });

  it("embeds the generated summary content and records the embedding model", async () => {
    const saveSummary = vi.fn(async () => "id");
    const raptorStore = fakeRaptorStore({ loadChunkVectors: vi.fn(async () => [member("c1")]), saveSummary });
    const clusterEngine = makeClusterEngine(async () => [[0]]);
    const embedder: Embedder = { embed: vi.fn(async () => [1, 2, 3]), dimensions: 3, model: "test-embedder-v2" };

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine, embedder }));
    await tree.execute(TENANT_ID);

    expect(saveSummary).toHaveBeenCalledWith(
      TENANT_ID,
      expect.objectContaining({ embedding: [1, 2, 3], embeddingModel: "test-embedder-v2" }),
    );
  });

  it("skips a cluster with zero member indices without calling summarizeCluster for it", async () => {
    const raptorStore = fakeRaptorStore({ loadChunkVectors: vi.fn(async () => [member("c1")]) });
    const clusterEngine = makeClusterEngine(async () => [[0], []]);
    const summarizeCluster = vi.fn(async () => "s");
    const enricher = fakeEnricher(summarizeCluster);

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine, enricher }));
    const result = await tree.execute(TENANT_ID);

    expect(summarizeCluster).toHaveBeenCalledTimes(1);
    expect(result.summariesCreated).toBe(1);
  });
});

describe("BuildRaptorTree.execute — max-member-sensitivity", () => {
  it("records the most restrictive sensitivity among a cluster's members", async () => {
    const members = [member("c1", "public"), member("c2", "confidential"), member("c3", "public")];
    const saveSummary = vi.fn(async () => "id");
    const raptorStore = fakeRaptorStore({ loadChunkVectors: vi.fn(async () => members), saveSummary });
    const clusterEngine = makeClusterEngine(async () => [[0, 1, 2]]);

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine }));
    await tree.execute(TENANT_ID);

    expect(saveSummary).toHaveBeenCalledWith(TENANT_ID, expect.objectContaining({ sensitivity: "confidential" }));
  });

  it("unions and deduplicates member chunkIds across the cluster", async () => {
    const members = [member("s1", "public", ["chunk-a", "chunk-b"]), member("s2", "public", ["chunk-b", "chunk-c"])];
    const saveSummary = vi.fn(async () => "id");
    const raptorStore = fakeRaptorStore({ loadChunkVectors: vi.fn(async () => members), saveSummary });
    const clusterEngine = makeClusterEngine(async () => [[0, 1]]);

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine }));
    await tree.execute(TENANT_ID);

    expect(saveSummary).toHaveBeenCalledWith(
      TENANT_ID,
      expect.objectContaining({ chunkIds: ["chunk-a", "chunk-b", "chunk-c"] }),
    );
  });
});

describe("BuildRaptorTree.execute — recursion across levels", () => {
  it("clusters level-0 summary embeddings into level 1 when level 0's cluster count stays >= 10", async () => {
    const level0Members = Array.from({ length: 12 }, (_, i) => member(`c${i}`));
    const level0Clusters = Array.from({ length: 10 }, (_, i) => [i]); // 10 clusters, >= 10 -> continue

    const level1Members = [member("l0-summary-a"), member("l0-summary-b")];
    const level1Clusters = [[0, 1]]; // 1 cluster, < 10 -> stop after level 1

    const loadChunkVectors = vi.fn(async () => level0Members);
    const loadSummaryVectors = vi.fn(async () => level1Members);
    const raptorStore = fakeRaptorStore({ loadChunkVectors, loadSummaryVectors });

    const cluster = vi.fn().mockResolvedValueOnce(level0Clusters).mockResolvedValueOnce(level1Clusters);
    const clusterEngine: ClusterEngine = { cluster };

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine }));
    const result = await tree.execute(TENANT_ID);

    expect(result.levelsBuilt).toEqual([0, 1]);
    expect(loadSummaryVectors).toHaveBeenCalledTimes(1);
    expect(loadSummaryVectors).toHaveBeenCalledWith(TENANT_ID, 0);
    expect(cluster).toHaveBeenCalledTimes(2);
  });

  it("stops after 3 levels total even when every level's cluster count stays >= 10", async () => {
    const manyMembers = Array.from({ length: 12 }, (_, i) => member(`m${i}`));
    const manyClusters = Array.from({ length: 10 }, (_, i) => [i]); // always 10 clusters -> would continue forever

    const loadChunkVectors = vi.fn(async () => manyMembers);
    const loadSummaryVectors = vi.fn(async () => manyMembers);
    const raptorStore = fakeRaptorStore({ loadChunkVectors, loadSummaryVectors });
    const clusterEngine = makeClusterEngine(async () => manyClusters);

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine }));
    const result = await tree.execute(TENANT_ID);

    // Levels 0, 1, 2 built (3 total) — level 3 never requested.
    expect(result.levelsBuilt).toEqual([0, 1, 2]);
    expect(clusterEngine.cluster).toHaveBeenCalledTimes(3);
    expect(loadSummaryVectors).toHaveBeenCalledTimes(2); // for level 1 (prior=0) and level 2 (prior=1)
    expect(loadSummaryVectors).toHaveBeenNthCalledWith(1, TENANT_ID, 0);
    expect(loadSummaryVectors).toHaveBeenNthCalledWith(2, TENANT_ID, 1);
  });

  it("stops recursing when a later level's members come back empty", async () => {
    const level0Members = Array.from({ length: 12 }, (_, i) => member(`c${i}`));
    const level0Clusters = Array.from({ length: 10 }, (_, i) => [i]);

    const loadChunkVectors = vi.fn(async () => level0Members);
    const loadSummaryVectors = vi.fn(async () => [] as RaptorMember[]); // level 1 has nothing to cluster
    const raptorStore = fakeRaptorStore({ loadChunkVectors, loadSummaryVectors });
    const clusterEngine = makeClusterEngine(async () => level0Clusters);

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine }));
    const result = await tree.execute(TENANT_ID);

    expect(result.levelsBuilt).toEqual([0]);
  });
});

describe("BuildRaptorTree.execute — per-cluster degrade on failure", () => {
  it("skips a cluster whose summarizeCluster call fails, without aborting the rest of the level", async () => {
    const members = [member("c1"), member("c2"), member("c3"), member("c4")];
    const saveSummary = vi.fn(async () => "id");
    const raptorStore = fakeRaptorStore({ loadChunkVectors: vi.fn(async () => members), saveSummary });
    const clusterEngine = makeClusterEngine(async () => [
      [0, 1],
      [2, 3],
    ]);
    const summarizeCluster = vi
      .fn()
      .mockRejectedValueOnce(new Error("provider unreachable"))
      .mockResolvedValueOnce("second cluster summary");
    const enricher = fakeEnricher(summarizeCluster);
    const onClusterFailure = vi.fn();

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine, enricher, onClusterFailure }));
    const result = await tree.execute(TENANT_ID);

    expect(result.summariesCreated).toBe(1);
    expect(saveSummary).toHaveBeenCalledTimes(1);
    expect(onClusterFailure).toHaveBeenCalledTimes(1);
    expect(onClusterFailure).toHaveBeenCalledWith(0, expect.any(Error));
  });

  it("skips a cluster whose saveSummary call fails, without aborting the run", async () => {
    const members = [member("c1"), member("c2")];
    const saveSummary = vi.fn().mockRejectedValueOnce(new Error("db unreachable")).mockResolvedValueOnce("id");
    const raptorStore = fakeRaptorStore({ loadChunkVectors: vi.fn(async () => members), saveSummary });
    const clusterEngine = makeClusterEngine(async () => [[0], [1]]);
    const onClusterFailure = vi.fn();

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine, onClusterFailure }));
    const result = await tree.execute(TENANT_ID);

    expect(result.summariesCreated).toBe(1);
    expect(onClusterFailure).toHaveBeenCalledTimes(1);
  });

  it("still returns normally (no throw) even when onClusterFailure is left at its default", async () => {
    const raptorStore = fakeRaptorStore({ loadChunkVectors: vi.fn(async () => [member("c1")]) });
    const clusterEngine = makeClusterEngine(async () => [[0]]);
    const enricher = fakeEnricher(async () => {
      throw new Error("boom");
    });

    const tree = new BuildRaptorTree(makeDeps({ raptorStore, clusterEngine, enricher }));

    await expect(tree.execute(TENANT_ID)).resolves.toEqual({ levelsBuilt: [0], summariesCreated: 0 });
  });
});

describe("BuildRaptorTree.execute — container indexing policy observability (Phase 3)", () => {
  it("reports how many chunks were withheld by policy, once per run, with counts only", async () => {
    const raptorStore = fakeRaptorStore({ countPolicyExcludedChunks: vi.fn(async () => 7) });
    const onExcludedByPolicy = vi.fn();
    const tree = new BuildRaptorTree(makeDeps({ raptorStore, onExcludedByPolicy }));

    await tree.execute(TENANT_ID);

    expect(onExcludedByPolicy).toHaveBeenCalledExactlyOnceWith({ tenantID: TENANT_ID, chunks: 7 });
  });

  it("stays silent when nothing was excluded", async () => {
    const onExcludedByPolicy = vi.fn();
    const tree = new BuildRaptorTree(makeDeps({ onExcludedByPolicy }));

    await tree.execute(TENANT_ID);

    expect(onExcludedByPolicy).not.toHaveBeenCalled();
  });

  it("never lets a failing exclusion count block the rebuild", async () => {
    const raptorStore = fakeRaptorStore({
      countPolicyExcludedChunks: vi.fn(async () => {
        throw new Error("count failed");
      }),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const tree = new BuildRaptorTree(makeDeps({ raptorStore }));

    await expect(tree.execute(TENANT_ID)).resolves.toEqual({ levelsBuilt: [], summariesCreated: 0 });
    expect(raptorStore.clearSummaries).toHaveBeenCalledWith(TENANT_ID);
    warn.mockRestore();
  });
});
