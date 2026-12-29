// The concrete `ClusterEngine` implementation backing RAPTOR's Layer 3
// (spec-indexing.md "Layer 3 — RAPTOR hierarchical summaries" steps 2-3;
// plan-phase-5.md "Layer 3 — RAPTOR summaries"). Vendor-touching (`umap-js`)
// — lives in adapters/, never domain/, per architecture rule 2, mirroring
// this package's own Tokenizer-adapter precedent (the PURE math — GMM/EM,
// membership thresholding, component-count heuristic — stays in
// domain/clustering/, exercised directly in its own unit tests; only the
// UMAP library call and the two-pass orchestration live here).
//
// LIBRARY CHOICE: `umap-js` (PAIR-code/umap-js on npm) — a suitable existing
// UMAP implementation was found (per this stage's brief: "check if a
// suitable npm package already exists ... or add one"), so it is used as-is
// rather than hand-rolled (real UMAP — fuzzy simplicial sets + spectral
// init + SGD layout optimization — is a much larger undertaking than GMM/EM
// and not something worth re-implementing for this phase). No comparable
// maintained GMM/soft-clustering package was found at the same quality bar,
// so that piece IS hand-rolled (domain/clustering/gmm.ts) — see that file's
// own doc comment.
//
// TWO-PASS ALGORITHM (spec-indexing.md step 2: "UMAP reduce (global pass,
// large n_neighbors; then local pass, small n_neighbors)"): the RAPTOR
// paper's own two-pass refinement — (1) a GLOBAL pass over the WHOLE input
// set with a large `n_neighbors` (captures broad structure), producing
// coarse clusters; (2) for each coarse cluster with more than one member, a
// LOCAL pass re-reducing + re-clustering just that subset with a small
// `n_neighbors` (finer, per-region structure). `cluster()`'s final output is
// the union of every local cluster (remapped back to the original input
// indices) — this IS the concrete shape `plan-phase-5.md`'s "a global pass,
// then a local pass" outline takes; the exact nesting wasn't pinned further
// than that outline, so this is this stage's own judgment call.
//
// TUNING DEFERRALS (plan-phase-5.md "Seam issues/open questions" — declared,
// not silent gaps): `n_neighbors` for each pass, UMAP's output
// dimensionality, `minDist`, and the GMM membership threshold are all
// starting-value choices seeded from the RAPTOR paper's own reference
// configuration and spec-indexing.md's "e.g. 0.1" example, adjustable via
// this class's constructor options (and, at the composition root, RAPTOR's
// own INDEXING_RAPTOR_* config namespace) without a port change. By
// contrast, the STOPPING conditions (cluster count < 10, 3 levels total) are
// NORMATIVE and live in app/build-raptor-tree.ts, not here — this class has
// no opinion on when BuildRaptorTree should stop recursing, only on how one
// clustering pass works.

import { UMAP } from "umap-js";

import { chooseComponentCount, type ComponentCountOptions } from "../../domain/clustering/component-count.js";
import { fitGmm, mulberry32, type FitGmmOptions } from "../../domain/clustering/gmm.js";
import { membershipToClusters } from "../../domain/clustering/membership.js";
import type { ClusterEngine } from "../../domain/ports.js";

export interface UmapGmmClusterEngineOptions {
  /** UMAP `n_neighbors` for the GLOBAL pass — large, to capture broad
   * corpus-wide structure. Default 30 (RAPTOR paper's own reference value
   * for its global pass). */
  globalNNeighbors?: number;
  /** UMAP `n_neighbors` for the LOCAL (per-global-cluster) pass — small, to
   * capture fine per-region structure. Default 10 (RAPTOR paper's own
   * reference value). */
  localNNeighbors?: number;
  /** UMAP's OUTPUT dimensionality (its `nComponents` option — distinct from
   * the GMM's own component/cluster count, chosen separately per pass by
   * `chooseComponentCount`). Default 10. */
  umapOutputDimensions?: number;
  /** UMAP `minDist`. Default 0 — RAPTOR's own reference config uses 0 (not
   * the ~0.1 typical for human-readable visualization) since this
   * reduction feeds a clustering step, not a plot: a tighter packing is
   * exactly what soft GMM clustering wants to work with. */
  minDist?: number;
  /** GMM membership cutoff (spec-indexing.md gives "e.g. 0.1" as an example
   * starting value, not a hard requirement). Default 0.1. */
  membershipThreshold?: number;
  /** Forwarded to `chooseComponentCount` for BOTH passes. */
  componentCount?: ComponentCountOptions;
  /** Forwarded to `fitGmm` for BOTH passes (`seed` here is UMAP's own
   * randomness seed — GMM re-seeds independently per call from the same
   * option, see `fitGmm`'s own `seed`). */
  gmm?: Pick<FitGmmOptions, "maxIterations" | "seed" | "varianceFloor">;
  /** Seeds UMAP's own `random` option (umap-js accepts an injectable PRNG),
   * kept SEPARATE from `gmm.seed` so the two libraries' randomness streams
   * are independently reproducible. Default 42. */
  seed?: number;
}

const DEFAULT_GLOBAL_N_NEIGHBORS = 30;
const DEFAULT_LOCAL_N_NEIGHBORS = 10;
const DEFAULT_UMAP_OUTPUT_DIMENSIONS = 10;
const DEFAULT_MIN_DIST = 0;
const DEFAULT_MEMBERSHIP_THRESHOLD = 0.1;
const DEFAULT_SEED = 42;

/** umap-js needs `nNeighbors < n` and behaves unreliably at very small `n` —
 * below this point, skip the dimensionality-REDUCTION step and cluster the
 * raw vectors directly (GMM/EM is still valid in the original, higher
 * dimensionality; only the reduction is skipped). */
const ENGINE_DEFAULTS: Required<UmapGmmClusterEngineOptions> = {
  globalNNeighbors: DEFAULT_GLOBAL_N_NEIGHBORS,
  localNNeighbors: DEFAULT_LOCAL_N_NEIGHBORS,
  umapOutputDimensions: DEFAULT_UMAP_OUTPUT_DIMENSIONS,
  minDist: DEFAULT_MIN_DIST,
  membershipThreshold: DEFAULT_MEMBERSHIP_THRESHOLD,
  componentCount: {},
  gmm: {},
  seed: DEFAULT_SEED,
};

/** Drops explicitly-undefined keys so they do not override defaults in a spread. */
function definedOnly<T extends object>(opts: T): Partial<T> {
  return Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) as Partial<T>;
}

const MIN_POINTS_FOR_UMAP = 4;

export class UmapGmmClusterEngine implements ClusterEngine {
  private readonly globalNNeighbors: number;
  private readonly localNNeighbors: number;
  private readonly umapOutputDimensions: number;
  private readonly minDist: number;
  private readonly membershipThreshold: number;
  private readonly componentCountOptions: ComponentCountOptions;
  private readonly gmmOptions: Pick<FitGmmOptions, "maxIterations" | "seed" | "varianceFloor">;
  private readonly random: () => number;

  constructor(opts: UmapGmmClusterEngineOptions = {}) {
    const o = { ...ENGINE_DEFAULTS, ...definedOnly(opts) };
    this.globalNNeighbors = o.globalNNeighbors;
    this.localNNeighbors = o.localNNeighbors;
    this.umapOutputDimensions = o.umapOutputDimensions;
    this.minDist = o.minDist;
    this.membershipThreshold = o.membershipThreshold;
    this.componentCountOptions = o.componentCount;
    this.gmmOptions = o.gmm;
    this.random = mulberry32(o.seed);
  }

  async cluster(vectors: number[][]): Promise<number[][]> {
    if (vectors.length === 0) {
      return [];
    }
    if (vectors.length === 1) {
      return [[0]];
    }

    const globalClusters = await this.clusterOnePass(vectors, this.globalNNeighbors);

    const finalClusters: number[][] = [];
    for (const globalCluster of globalClusters) {
      if (globalCluster.length <= 1) {
        // A singleton global cluster has nothing left to split further.
        finalClusters.push(globalCluster);
        continue;
      }

      const subVectors = globalCluster.map((index) => vectors[index]);
      const localClusters = await this.clusterOnePass(subVectors, this.localNNeighbors);
      for (const localCluster of localClusters) {
        // Remap local (subVectors-relative) indices back to the ORIGINAL
        // input's indices before returning.
        finalClusters.push(localCluster.map((localIndex) => globalCluster[localIndex]));
      }
    }

    return finalClusters;
  }

  private async clusterOnePass(vectors: number[][], nNeighbors: number): Promise<number[][]> {
    const reduced = await this.reduce(vectors, nNeighbors);
    const componentCount = chooseComponentCount(vectors.length, this.componentCountOptions);
    if (componentCount === 0) {
      return [];
    }
    const membership = fitGmm(reduced, componentCount, this.gmmOptions);
    return membershipToClusters(membership, this.membershipThreshold);
  }

  private async reduce(vectors: number[][], nNeighbors: number): Promise<number[][]> {
    const n = vectors.length;
    const dims = vectors[0].length;
    const effectiveNeighbors = Math.max(2, Math.min(nNeighbors, n - 1));
    const effectiveComponents = Math.min(this.umapOutputDimensions, dims, n - 1);

    if (n < MIN_POINTS_FOR_UMAP || effectiveComponents < 1) {
      return vectors;
    }

    const umap = new UMAP({
      nComponents: effectiveComponents,
      nNeighbors: effectiveNeighbors,
      minDist: this.minDist,
      random: this.random,
    });
    return umap.fitAsync(vectors);
  }
}
