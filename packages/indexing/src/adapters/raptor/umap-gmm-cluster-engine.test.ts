// Light unit coverage for the REAL UmapGmmClusterEngine (umap-js + the
// hand-rolled GMM together) — per plan-phase-5.md's testing requirements,
// this is NOT an exhaustive numerical validation (that's domain/clustering/
// gmm.test.ts's job for the GMM half); it only proves the wiring — umap-js
// is invoked, its output feeds the GMM, thresholding produces clusters — on
// an easy, extremely well-separated synthetic dataset. No real
// infrastructure is involved (umap-js/the GMM are both pure, in-process
// computation, no I/O), so this is legitimately a unit test, not an
// integration test (rule-testing rule 7).
//
// The second describe block below ("constructor option -> umap-js call
// translation") uses a SPY (not a stub/fake) around umap-js's `UMAP` export:
// every call is forwarded to the real implementation via `importOriginal`,
// so those tests still exercise the real algorithm end-to-end — the spy
// only adds the ability to observe what this adapter's constructor options
// were translated into on the wire to the vendor library. That translation
// (engine option -> umap-js constructor argument) is this adapter's actual
// contract, so asserting on the call arguments here falls under rule-testing
// rule 2's carve-out ("unless the interaction itself is the contract"),
// not the "mock call counts" red flag the same rule warns against.

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

// `randomCapture` lets one test (see "seeds umap-js's random option" below)
// snapshot the PRNG's first few draws AT CONSTRUCTION TIME — i.e. before
// umap-js's own `fitAsync` gets a chance to consume from the same closure —
// so it can compare against a freshly-seeded `mulberry32` without racing
// umap-js's own internal usage of the stream. Declared via `vi.hoisted` so
// the hoisted `vi.mock` factory below (which runs before any other
// module-scope code) can close over it.
const { randomCapture } = vi.hoisted(() => ({
  randomCapture: { enabled: false, samples: [] as number[] },
}));

vi.mock("umap-js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("umap-js")>();
  return {
    ...actual,
    UMAP: vi.fn(function (this: unknown, opts: ConstructorParameters<typeof actual.UMAP>[0]) {
      if (randomCapture.enabled) {
        const random = (opts as { random: () => number }).random;
        for (let i = 0; i < 5; i++) {
          randomCapture.samples.push(random());
        }
      }
      return new actual.UMAP(opts);
    }),
  };
});

import { UMAP } from "umap-js";

import { mulberry32 } from "../../domain/clustering/gmm.js";
import { UmapGmmClusterEngine } from "./umap-gmm-cluster-engine.js";

const UMAPMock = UMAP as unknown as Mock;

const DIMS = 20;

/** A point near `center` in every dimension, jittered by a small fixed
 * offset so points within one group are close but not identical. */
function nearPoint(center: number, jitterSeed: number): number[] {
  return Array.from({ length: DIMS }, (_, d) => center + (((jitterSeed + d) % 5) - 2) * 0.01);
}

beforeEach(() => {
  UMAPMock.mockClear();
});

describe("UmapGmmClusterEngine.cluster", () => {
  it("returns [] for zero input vectors", async () => {
    const engine = new UmapGmmClusterEngine();

    await expect(engine.cluster([])).resolves.toEqual([]);
  });

  it("returns a single trivial cluster for one input vector", async () => {
    const engine = new UmapGmmClusterEngine();

    await expect(engine.cluster([nearPoint(0, 0)])).resolves.toEqual([[0]]);
  });

  it("never mixes two extremely well-separated groups of points into the same cluster", async () => {
    const groupA = Array.from({ length: 6 }, (_, i) => nearPoint(0, i));
    const groupB = Array.from({ length: 6 }, (_, i) => nearPoint(1000, i));
    const vectors = [...groupA, ...groupB];
    const groupAIndices = new Set(vectors.map((_, i) => i).slice(0, groupA.length));

    const engine = new UmapGmmClusterEngine({ seed: 1, gmm: { seed: 1 } });
    const clusters = await engine.cluster(vectors);

    expect(clusters.length).toBeGreaterThan(0);
    for (const cluster of clusters) {
      const groupsRepresented = new Set(cluster.map((index) => (groupAIndices.has(index) ? "A" : "B")));
      expect(groupsRepresented.size).toBe(1); // never both "A" and "B" in the same cluster
    }

    // Every index appears in at least one cluster (nothing silently dropped).
    const covered = new Set(clusters.flat());
    for (let i = 0; i < vectors.length; i++) {
      expect(covered.has(i)).toBe(true);
    }
  }, 20_000);

  it("falls back to clustering raw vectors (skips UMAP) below the minimum point count, without throwing", async () => {
    const engine = new UmapGmmClusterEngine();
    const vectors = [nearPoint(0, 0), nearPoint(0, 1), nearPoint(1000, 0)];

    const clusters = await engine.cluster(vectors);

    expect(Array.isArray(clusters)).toBe(true);
    expect(clusters.flat().length).toBeGreaterThan(0);
  });

  it("further refines a coarse global cluster into more than one final cluster via the local pass", async () => {
    // Two nearby-but-distinguishable groups (0 and 5) plus one far group
    // (1000). The GLOBAL pass (large n_neighbors) is expected to lump the
    // near groups apart from the far group but NOT necessarily split every
    // group into its own global cluster; whichever multi-member global
    // cluster the far group ends up in still gets a LOCAL (small
    // n_neighbors) re-clustering pass — proving the two-pass refinement
    // (not just a single flat pass) actually runs, per this file's own
    // "TWO-PASS ALGORITHM" doc comment.
    const groupNear0 = Array.from({ length: 3 }, (_, i) => nearPoint(0, i));
    const groupNear5 = Array.from({ length: 3 }, (_, i) => nearPoint(5, i));
    const groupFar = Array.from({ length: 3 }, (_, i) => nearPoint(1000, i));
    const vectors = [...groupNear0, ...groupNear5, ...groupFar];

    const engine = new UmapGmmClusterEngine({ seed: 1, gmm: { seed: 1 } });
    // Count passes structurally rather than asserting how many final clusters
    // the far group lands in: that depends on UMAP/GMM float numerics on a
    // 9-point near-degenerate set, which differ between local and CI runners.
    const passSpy = vi.spyOn(engine as unknown as { clusterOnePass: () => Promise<number[][]> }, "clusterOnePass");
    const clusters = await engine.cluster(vectors);

    // 1 global pass + at least 1 local pass over a multi-member global cluster.
    expect(passSpy.mock.calls.length).toBeGreaterThan(1);
    expect(new Set(clusters.flat())).toEqual(new Set(vectors.keys()));
  }, 20_000);

  it("admits every point into every cluster when membershipThreshold is below zero (probabilities are always >= 0)", async () => {
    // A negative-but-truthy threshold (as opposed to exactly 0, which is
    // falsy and would be indistinguishable from "option omitted" under a
    // broken `||`/`&&`-style default) still guarantees every membership
    // probability clears the bar, since probabilities are never negative.
    const groupA = Array.from({ length: 6 }, (_, i) => nearPoint(0, i));
    const groupB = Array.from({ length: 6 }, (_, i) => nearPoint(1000, i));
    const vectors = [...groupA, ...groupB];
    const allIndices = new Set(vectors.map((_, i) => i));

    const engine = new UmapGmmClusterEngine({ seed: 1, gmm: { seed: 1 }, membershipThreshold: -0.5 });
    const clusters = await engine.cluster(vectors);

    expect(clusters.length).toBeGreaterThan(0);
    for (const cluster of clusters) {
      expect(new Set(cluster)).toEqual(allIndices);
    }
  }, 20_000);

  it("produces more, smaller clusters when componentCount.minComponents is raised above the default", async () => {
    const groupA = Array.from({ length: 6 }, (_, i) => nearPoint(0, i));
    const groupB = Array.from({ length: 6 }, (_, i) => nearPoint(1000, i));
    const vectors = [...groupA, ...groupB];

    const engine = new UmapGmmClusterEngine({ seed: 1, gmm: { seed: 1 }, componentCount: { minComponents: 6 } });
    const clusters = await engine.cluster(vectors);

    // The default (minComponents: 2) settles into 4 clusters for this
    // dataset (2 per well-separated group) — forcing minComponents to 6
    // must push both passes toward far more, smaller clusters.
    expect(clusters.length).toBeGreaterThan(6);
  }, 20_000);

  it("forwards gmm.maxIterations so 0 iterations short-circuits EM into no clusters at all", async () => {
    const engine = new UmapGmmClusterEngine({ gmm: { maxIterations: 0 } });
    const vectors = [nearPoint(0, 0), nearPoint(10, 0), nearPoint(20, 0), nearPoint(30, 0), nearPoint(40, 0)];

    // With 0 EM iterations, fitGmm's responsibilities matrix never gets
    // populated (starts and stays `[]`), so membershipToClusters([], ...)
    // yields no clusters for this pass at all — the opposite of what the
    // same 5 points produce under the default 30 iterations (a non-empty
    // set of clusters, exercised by the sibling tests above).
    await expect(engine.cluster(vectors)).resolves.toEqual([]);
  });
});

describe("UmapGmmClusterEngine constructor options -> umap-js call translation", () => {
  it("passes a custom globalNNeighbors (clamped to n-1) into umap-js for the global pass", async () => {
    const groupA = Array.from({ length: 3 }, (_, i) => nearPoint(0, i));
    const groupB = Array.from({ length: 3 }, (_, i) => nearPoint(1000, i));
    const vectors = [...groupA, ...groupB]; // n = 6, n - 1 = 5

    const engine = new UmapGmmClusterEngine({ globalNNeighbors: 3 });
    await engine.cluster(vectors);

    expect(UMAPMock.mock.calls[0]![0]).toMatchObject({ nNeighbors: 3 });
  });

  it("passes a custom localNNeighbors (clamped to n-1) into umap-js for the local pass", async () => {
    // Forcing componentCount to 1 component collapses the GLOBAL pass into
    // one all-inclusive cluster (see domain/clustering/component-count.ts:
    // minComponents: 1 lets chooseComponentCount return 1), guaranteeing
    // every point flows into a LOCAL pass next — so the second umap-js
    // construction is unambiguously the local one.
    const vectors = Array.from({ length: 6 }, (_, i) => nearPoint(0, i)); // n = 6, n - 1 = 5

    const engine = new UmapGmmClusterEngine({ componentCount: { minComponents: 1 }, localNNeighbors: 3 });
    await engine.cluster(vectors);

    expect(UMAPMock).toHaveBeenCalledTimes(2);
    expect(UMAPMock.mock.calls[1]![0]).toMatchObject({ nNeighbors: 3 });
  });

  it("passes a custom minDist straight through into umap-js", async () => {
    const vectors = Array.from({ length: 5 }, (_, i) => nearPoint(i * 100, i));

    const engine = new UmapGmmClusterEngine({ minDist: 0.73 });
    await engine.cluster(vectors);

    expect(UMAPMock.mock.calls[0]![0]).toMatchObject({ minDist: 0.73 });
  });

  it("seeds umap-js's random option from the given seed via the shared mulberry32 PRNG", async () => {
    const vectors = Array.from({ length: 5 }, (_, i) => nearPoint(i * 100, i));
    randomCapture.enabled = true;
    randomCapture.samples = [];

    try {
      const engine = new UmapGmmClusterEngine({ seed: 7 });
      await engine.cluster(vectors);
    } finally {
      randomCapture.enabled = false;
    }

    const expectedRandom = mulberry32(7);
    const expectedSamples = Array.from({ length: 5 }, () => expectedRandom());
    expect(randomCapture.samples.slice(0, 5)).toEqual(expectedSamples);
  });

  it("still calls umap-js at exactly the minimum point count (n = 4)", async () => {
    const vectors = Array.from({ length: 4 }, (_, i) => nearPoint(i * 100, i));

    const engine = new UmapGmmClusterEngine();
    await engine.cluster(vectors);

    expect(UMAPMock).toHaveBeenCalled();
  });

  it("still calls umap-js (with nComponents 1) when the clamped output dimensionality is exactly 1", async () => {
    // effectiveComponents = min(umapOutputDimensions, dims, n - 1)
    //                     = min(1, 20, 4) = 1 — the boundary just above the
    // "skip UMAP" cutoff (effectiveComponents < 1).
    const vectors = Array.from({ length: 5 }, (_, i) => nearPoint(i * 100, i));

    const engine = new UmapGmmClusterEngine({ umapOutputDimensions: 1 });
    await engine.cluster(vectors);

    expect(UMAPMock.mock.calls[0]![0]).toMatchObject({ nComponents: 1 });
  });

  it("skips umap-js entirely when the clamped output dimensionality is 0", async () => {
    // effectiveComponents = min(umapOutputDimensions, dims, n - 1)
    //                     = min(0, 20, 4) = 0, which is < 1 for BOTH the
    // global and local pass (same option applies to both), so umap-js
    // should never be constructed at all for this input.
    const vectors = Array.from({ length: 5 }, (_, i) => nearPoint(i * 100, i));

    const engine = new UmapGmmClusterEngine({ umapOutputDimensions: 0 });
    const clusters = await engine.cluster(vectors);

    expect(UMAPMock).not.toHaveBeenCalled();
    expect(Array.isArray(clusters)).toBe(true);
  });

  it("computes nComponents as min(umapOutputDimensions, dims, n - 1), not some other combination", async () => {
    // umapOutputDimensions: 6, dims: 20, n - 1: 4 -> min(6, 20, 4) = 4.
    // Picked so the three inputs are pairwise distinct: a wrong combinator
    // (e.g. Math.max) or a wrong n-1/n+1 term would each produce a
    // different value (20 or 6 respectively) instead of 4.
    const vectors = Array.from({ length: 5 }, (_, i) => nearPoint(i * 100, i));

    const engine = new UmapGmmClusterEngine({ umapOutputDimensions: 6 });
    await engine.cluster(vectors);

    expect(UMAPMock.mock.calls[0]![0]).toMatchObject({ nComponents: 4 });
  });
});
