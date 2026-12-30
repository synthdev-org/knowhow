// Diagonal-covariance Gaussian Mixture Model, fit via Expectation-
// Maximization, producing SOFT (probabilistic) cluster membership — the
// property RAPTOR's Layer 3 needs (spec-indexing.md: "GMM's soft membership
// is the key property: a chunk can belong to more than one cluster").
//
// Hand-rolled rather than a third-party package: no actively maintained,
// well-typed GMM/EM implementation was found in the npm ecosystem at the
// quality bar `umap-js` (this phase's dimensionality-reduction dependency,
// see adapters/raptor/umap-gmm-cluster-engine.ts) meets — see this phase's
// handoff report for the library survey. Pure, deterministic given a seed
// (no I/O, no vendor SDK) — lives in domain/ per architecture rule 2,
// exercised DIRECTLY in tests (rule-testing rule 4: a type this module owns
// outright, never faked).
//
// Deliberately simplified relative to a production GMM library: fixed
// iteration count (no log-likelihood convergence check), k-means++ seeding,
// a variance floor to avoid degenerate/singular components when a cluster
// collapses onto very few/identical points. Good enough for RAPTOR's use
// (soft-assign a few hundred/thousand embeddings into a double-digit number
// of clusters) without pulling in a heavier numerical dependency.

export interface FitGmmOptions {
  /** Fixed EM iteration count — no log-likelihood convergence check (a
   * deliberate simplification, see module doc). Default 30. */
  maxIterations?: number;
  /** Seeded PRNG state for deterministic k-means++ initialization — the SAME
   * input always produces the SAME clusters for a fixed seed. Default 42. */
  seed?: number;
  /** Added to every diagonal variance term to avoid a singular
   * (zero-variance) component. Default 1e-6. */
  varianceFloor?: number;
}

const DEFAULT_MAX_ITERATIONS = 30;
const DEFAULT_SEED = 42;
const DEFAULT_VARIANCE_FLOOR = 1e-6;

/** Deterministic mulberry32 PRNG — tiny, dependency-free, good enough for
 * k-means++ seeding (not cryptographic). Exported so
 * adapters/raptor/umap-gmm-cluster-engine.ts can seed umap-js's own
 * `random` option with the SAME tiny generator rather than duplicating it —
 * the two seeded streams are still independent instances (each call creates
 * its own closured `a`), just sharing one implementation. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = Math.trunc(a + 0x6d2b79f5);
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Bounds-safe element reads/writes (noUncheckedIndexedAccess without `!`). */
const num = (a: readonly number[], i: number): number => a.at(i) ?? 0;
const vec = (vs: readonly number[][], i: number): number[] => vs.at(i) ?? [];
const addAt = (a: number[], i: number, x: number): void => void a.splice(i, 1, num(a, i) + x);
const divAt = (a: number[], i: number, x: number): void => void a.splice(i, 1, num(a, i) / x);

function squaredDistance(a: number[], b: number[]): number {
  let sum = 0;
  for (let d = 0; d < a.length; d++) {
    const diff = num(a, d) - num(b, d);
    sum += diff * diff;
  }
  return sum;
}

/** k-means++ seeding: first center uniformly at random, each subsequent
 * center chosen with probability proportional to its squared distance to the
 * nearest already-chosen center — spreads initial means out instead of
 * risking several landing in the same region. */
function seedMeans(vectors: number[][], k: number, random: () => number): number[][] {
  const n = vectors.length;
  const means: number[][] = [vec(vectors, Math.floor(random() * n)).slice()];

  while (means.length < k) {
    const distances = vectors.map((v) => Math.min(...means.map((m) => squaredDistance(v, m))));
    const total = distances.reduce((sum, d) => sum + d, 0);

    if (total === 0) {
      // Every remaining point coincides with an existing mean — fall back to
      // a uniform choice rather than dividing by zero.
      means.push(vec(vectors, Math.floor(random() * n)).slice());
      continue;
    }

    let target = random() * total;
    let chosen = vec(vectors, n - 1);
    for (let i = 0; i < n; i++) {
      target -= num(distances, i);
      if (target <= 0) {
        chosen = vec(vectors, i);
        break;
      }
    }
    means.push(chosen.slice());
  }

  return means;
}

function dimensionwiseVariance(vectors: number[][]): number[] {
  const n = vectors.length;
  const dims = vec(vectors, 0).length;
  const mean = new Array(dims).fill(0) as number[];
  for (const v of vectors) {
    for (let d = 0; d < dims; d++) {
      addAt(mean, d, num(v, d));
    }
  }
  for (let d = 0; d < dims; d++) {
    divAt(mean, d, n);
  }

  const variance = new Array(dims).fill(0) as number[];
  for (const v of vectors) {
    for (let d = 0; d < dims; d++) {
      const diff = num(v, d) - num(mean, d);
      addAt(variance, d, diff * diff);
    }
  }
  for (let d = 0; d < dims; d++) {
    divAt(variance, d, n);
  }
  return variance;
}

/** log N(x | mean, diag(variance)) — computed in full (not just up to an
 * additive constant) since components' differing variances/weights must be
 * weighed genuinely against each other. */
function logGaussianDensity(x: number[], mean: number[], variance: number[]): number {
  let logDensity = 0;
  for (let d = 0; d < x.length; d++) {
    const v = num(variance, d);
    const diff = num(x, d) - num(mean, d);
    logDensity += -0.5 * (Math.log(2 * Math.PI * v) + (diff * diff) / v);
  }
  return logDensity;
}

function logSumExp(values: number[]): number {
  const max = Math.max(...values);
  if (!Number.isFinite(max)) {
    return max; // every value is -Infinity (a genuinely zero-probability row) — stays -Infinity, never NaN
  }
  const sum = values.reduce((acc, v) => acc + Math.exp(v - max), 0);
  return max + Math.log(sum);
}

/** E-step: responsibilities[i][c] via log-sum-exp for numerical stability. */
function computeResponsibilities(
  vectors: number[][],
  means: number[][],
  variances: number[][],
  weights: number[],
): number[][] {
  return vectors.map((v) => {
    const logWeighted = means.map((mean, c) => Math.log(num(weights, c)) + logGaussianDensity(v, mean, vec(variances, c)));
    const logTotal = logSumExp(logWeighted);
    return logWeighted.map((lw) => Math.exp(lw - logTotal));
  });
}

function computeEffectiveCounts(responsibilities: number[][], componentCount: number): number[] {
  const effectiveCounts = new Array(componentCount).fill(0) as number[];
  for (const row of responsibilities) {
    for (let c = 0; c < componentCount; c++) {
      addAt(effectiveCounts, c, num(row, c));
    }
  }
  return effectiveCounts;
}

function reestimateMeans(
  vectors: number[][],
  responsibilities: number[][],
  effectiveCounts: number[],
  componentCount: number,
  dims: number,
  n: number,
  random: () => number,
): number[][] {
  const newMeans: number[][] = [];
  for (let c = 0; c < componentCount; c++) {
    const nc = num(effectiveCounts, c);
    const mean = new Array(dims).fill(0) as number[];
    if (nc > 0) {
      for (let i = 0; i < n; i++) {
        const r = num(vec(responsibilities, i), c);
        for (let d = 0; d < dims; d++) {
          addAt(mean, d, r * num(vec(vectors, i), d));
        }
      }
      for (let d = 0; d < dims; d++) {
        divAt(mean, d, nc);
      }
    } else {
      // A component collapsed to zero effective members this iteration —
      // re-seed it from a random point rather than leaving it stuck at a
      // mean no point supports (a standard EM degeneracy guard).
      mean.splice(0, dims, ...vec(vectors, Math.floor(random() * n)));
    }
    newMeans.push(mean);
  }
  return newMeans;
}

interface GmmShape {
  componentCount: number;
  dims: number;
  n: number;
}

function reestimateVariances(
  vectors: number[][],
  responsibilities: number[][],
  newMeans: number[][],
  effectiveCounts: number[],
  shape: GmmShape,
  globalVariance: number[],
  varianceFloor: number,
): number[][] {
  const { componentCount, dims, n } = shape;
  const newVariances: number[][] = [];
  for (let c = 0; c < componentCount; c++) {
    const nc = num(effectiveCounts, c);
    const variance = new Array(dims).fill(0) as number[];
    if (nc > 0) {
      for (let i = 0; i < n; i++) {
        const r = num(vec(responsibilities, i), c);
        for (let d = 0; d < dims; d++) {
          const diff = num(vec(vectors, i), d) - num(vec(newMeans, c), d);
          addAt(variance, d, r * diff * diff);
        }
      }
      for (let d = 0; d < dims; d++) {
        variance.splice(d, 1, Math.max(num(variance, d) / nc, varianceFloor));
      }
    } else {
      variance.splice(0, dims, ...globalVariance);
    }
    newVariances.push(variance);
  }
  return newVariances;
}

/**
 * Fits a K-component diagonal-covariance GMM via EM and returns the SOFT
 * membership matrix: `membership[i][k]` = the posterior probability that
 * vector `i` belongs to component `k` (each row sums to ~1).
 *
 * `k` is clamped to `[1, vectors.length]` — asking for more components than
 * points would otherwise leave some components with no data to fit at all.
 * `k <= 1` (after clamping) short-circuits to "everything is one cluster,
 * probability 1" — EM over a single component has no meaningful E/M step.
 */
export function fitGmm(vectors: number[][], k: number, opts: FitGmmOptions = {}): number[][] {
  const n = vectors.length;
  if (n === 0) {
    return [];
  }
  const componentCount = Math.max(1, Math.min(k, n));
  if (componentCount === 1) {
    return vectors.map(() => [1]);
  }

  const random = mulberry32(opts.seed ?? DEFAULT_SEED);
  const maxIterations = opts.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const varianceFloor = opts.varianceFloor ?? DEFAULT_VARIANCE_FLOOR;
  const dims = vec(vectors, 0).length;

  const globalVariance = dimensionwiseVariance(vectors).map((v) => Math.max(v, varianceFloor));

  let means = seedMeans(vectors, componentCount, random);
  let variances: number[][] = means.map(() => globalVariance.slice());
  let weights: number[] = new Array(componentCount).fill(1 / componentCount) as number[];
  let responsibilities: number[][] = [];

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    responsibilities = computeResponsibilities(vectors, means, variances, weights);

    const effectiveCounts = computeEffectiveCounts(responsibilities, componentCount);
    const newMeans = reestimateMeans(vectors, responsibilities, effectiveCounts, componentCount, dims, n, random);
    const newVariances = reestimateVariances(
      vectors,
      responsibilities,
      newMeans,
      effectiveCounts,
      { componentCount, dims, n },
      globalVariance,
      varianceFloor,
    );

    const newWeights = effectiveCounts.map((nc) => Math.max(nc / n, Number.EPSILON));
    const weightSum = newWeights.reduce((sum, w) => sum + w, 0);

    means = newMeans;
    variances = newVariances;
    weights = newWeights.map((w) => w / weightSum);
  }

  return responsibilities;
}
