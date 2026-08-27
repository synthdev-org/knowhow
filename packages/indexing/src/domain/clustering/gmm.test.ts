// Unit coverage for fitGmm (rule-testing rule 1 — new logic with branches
// needs a test in the same change). Per plan-phase-5.md's testing
// requirements, this is NOT an exhaustive numerical validation of the EM
// algorithm — just proof that BuildRaptorTree's real clustering dependency
// behaves sanely on an easy, well-separated synthetic dataset: soft
// membership sums to ~1 per row, and well-separated points land under the
// correct component.

import { describe, expect, it } from "vitest";

import { fitGmm, mulberry32 } from "./gmm.js";

function argmax(row: number[]): number {
  let best = 0;
  for (let i = 1; i < row.length; i++) {
    if (row[i]! > row[best]!) {
      best = i;
    }
  }
  return best;
}

/** Row-by-row, value-by-value comparison with floating-point tolerance —
 * for golden-value tests below that pin down fitGmm's exact numeric output
 * for a fixed input/seed. This is a legitimate behavior test for a pure,
 * deterministic function (rule-testing rule 2: input -> output), not an
 * implementation-detail test — but exact bit-for-bit equality is too
 * brittle across engines, hence toBeCloseTo per element. */
function expectMembershipCloseTo(actual: number[][], expected: number[][], precision = 9): void {
  expect(actual).toHaveLength(expected.length);
  for (let i = 0; i < expected.length; i++) {
    expect(actual[i]).toHaveLength(expected[i]!.length);
    for (let c = 0; c < expected[i]!.length; c++) {
      expect(actual[i]![c]).toBeCloseTo(expected[i]![c]!, precision);
    }
  }
}

/** Same idea, but compares in log space. After several EM iterations on
 * well-separated data, posteriors legitimately saturate to ~0/~1 (e.g.
 * 9.8e-53) — plain absolute tolerance can't tell a correct near-zero value
 * apart from a differently-wrong near-zero value produced by a broken
 * computation, since both round to "basically 0". Comparing
 * log(actual) vs log(expected) preserves the many orders-of-magnitude
 * difference a wrong computation produces while still tolerating ordinary
 * floating-point noise. */
function expectMembershipLogCloseTo(actual: number[][], expected: number[][], logTolerance = 1e-2): void {
  expect(actual).toHaveLength(expected.length);
  for (let i = 0; i < expected.length; i++) {
    expect(actual[i]).toHaveLength(expected[i]!.length);
    for (let c = 0; c < expected[i]!.length; c++) {
      const a = actual[i]![c]!;
      const e = expected[i]![c]!;
      expect(Math.abs(Math.log(a) - Math.log(e))).toBeLessThan(logTolerance);
    }
  }
}

describe("fitGmm", () => {
  it("returns [] for zero input vectors", () => {
    expect(fitGmm([], 3)).toEqual([]);
  });

  it("returns a single trivial cluster (probability 1) when k clamps to 1", () => {
    const vectors = [
      [0, 0],
      [1, 1],
      [2, 2],
    ];

    expect(fitGmm(vectors, 1)).toEqual([[1], [1], [1]]);
  });

  it("clamps k to the number of vectors when k exceeds it", () => {
    const vectors = [
      [0, 0],
      [10, 10],
    ];

    const membership = fitGmm(vectors, 5);

    expect(membership).toHaveLength(2);
    expect(membership[0]).toHaveLength(2); // clamped to n=2 components, not the requested 5
  });

  it("every row's responsibilities sum to ~1", () => {
    const vectors = [
      [0, 0],
      [0.1, 0.1],
      [-0.1, 0],
      [10, 10],
      [10.1, 9.9],
      [9.9, 10.1],
    ];

    const membership = fitGmm(vectors, 2);

    for (const row of membership) {
      const sum = row.reduce((acc, p) => acc + p, 0);
      expect(sum).toBeCloseTo(1, 5);
    }
  });

  it("assigns two well-separated clusters of points to the correct component (deterministic given the default seed)", () => {
    const clusterA = [
      [0, 0],
      [0.1, 0.1],
      [-0.1, 0],
      [0, -0.1],
      [0.1, -0.1],
    ];
    const clusterB = [
      [10, 10],
      [10.1, 9.9],
      [9.9, 10.1],
      [10, 10.1],
      [9.9, 9.9],
    ];
    const vectors = [...clusterA, ...clusterB];

    const membership = fitGmm(vectors, 2, { seed: 7 });
    const assignments = membership.map(argmax);

    // Every clusterA point shares one component; every clusterB point shares
    // the OTHER component (not necessarily index 0/1 — EM doesn't promise a
    // fixed component ordering).
    const aComponents = new Set(assignments.slice(0, clusterA.length));
    const bComponents = new Set(assignments.slice(clusterA.length));
    expect(aComponents.size).toBe(1);
    expect(bComponents.size).toBe(1);
    expect([...aComponents][0]).not.toBe([...bComponents][0]);
  });

  it("is deterministic for a fixed seed — same input, same output", () => {
    const vectors = [
      [0, 0],
      [0.2, 0.1],
      [8, 9],
      [9, 8.5],
      [4, 4.5],
    ];

    const first = fitGmm(vectors, 2, { seed: 123 });
    const second = fitGmm(vectors, 2, { seed: 123 });

    expect(second).toEqual(first);
  });

  // Golden-value tests: exact numeric output for fixed input/seed/iteration
  // count, computed once from this module's real implementation. Unlike the
  // qualitative tests above (sum-to-1, correct-cluster-argmax), these are
  // sensitive to the EXACT arithmetic in k-means++ seeding, the E-step
  // (log-density, log-sum-exp normalization), and the M-step (mean/variance/
  // weight re-estimation) — a well-separated, many-iteration scenario
  // "washes out" most single-step arithmetic errors because EM still
  // converges to the intuitively correct clustering regardless, which is
  // exactly why these low-iteration/precise-value tests are needed.

  it("produces the exact posterior matrix for a single EM step with a custom seed", () => {
    // Seed 5 is truthy/non-default — distinguishes `opts.seed ?? DEFAULT_SEED`
    // from a mutated `opts.seed && DEFAULT_SEED` (falls back to 42 whenever
    // opts.seed is truthy, which would silently re-run with the wrong seed).
    const vectors = [
      [0, 0],
      [2, 1],
      [8, 7],
      [9, 9],
      [4, 3],
    ];

    const membership = fitGmm(vectors, 2, { seed: 5, maxIterations: 1 });

    expectMembershipCloseTo(membership, [
      [0.0013789920210503298, 0.9986210079789497],
      [0.008698023219924689, 0.9913019767800749],
      [0.9432873611583685, 0.05671263884163164],
      [0.9913019767800749, 0.008698023219924689],
      [0.0979548728287184, 0.9020451271712815],
    ]);
  });

  it("produces the exact posterior matrix after 3 EM steps (exercises the mean/variance/weight re-estimation loops)", () => {
    const vectors = [
      [0, 0],
      [1, 2],
      [3, 1],
      [9, 8],
      [8, 10],
      [10, 9],
    ];

    const membership = fitGmm(vectors, 2, { maxIterations: 3 });

    expectMembershipLogCloseTo(membership, [
      [9.810630104402995e-53, 1],
      [5.238008923335361e-37, 1],
      [1.0001423830217241e-32, 1],
      [1, 9.470430217589472e-25],
      [1, 7.583861040261116e-33],
      [1, 6.464295865166867e-32],
    ]);
  });

  it("respects a configured varianceFloor that exceeds the data's natural variance", () => {
    // Small-spread data (natural per-dimension variance well under 5) so a
    // varianceFloor of 5 actually clamps upward, while a floor of 1e-6 does
    // not — distinguishes `Math.max(v, varianceFloor)` from a mutated
    // `Math.min(v, varianceFloor)`.
    const vectors = [
      [0, 0],
      [0.1, 0.05],
      [0.2, 0.15],
      [0.9, 1],
      [1, 0.9],
    ];

    const tinyFloor = fitGmm(vectors, 2, { seed: 5, maxIterations: 1, varianceFloor: 1e-6 });
    const bigFloor = fitGmm(vectors, 2, { seed: 5, maxIterations: 1, varianceFloor: 5 });

    expectMembershipCloseTo(tinyFloor, [
      [0.008815907923629683, 0.9911840920763704],
      [0.016190848865851117, 0.9838091511341489],
      [0.03666251633766229, 0.9633374836623378],
      [0.9633374836623378, 0.03666251633766229],
      [0.9613972982059102, 0.0386027017940896],
    ]);
    expectMembershipCloseTo(bigFloor, [
      [0.45642333735551016, 0.5435766626444902],
      [0.4620108542298698, 0.5379891457701304],
      [0.4697245822437017, 0.5302754177562982],
      [0.5302754177562982, 0.4697245822437017],
      [0.5295281002434977, 0.47047189975650267],
    ]);
    // The two floors must produce genuinely different posteriors — proves
    // varianceFloor is actually wired into the computation, not just present
    // in both runs identically.
    expect(bigFloor[0]![0]).not.toBeCloseTo(tinyFloor[0]![0]!, 3);
  });

  it("weights k-means++ seed selection by distance to the NEAREST existing mean, not the farthest", () => {
    // Three duplicate-heavy value clusters and k=4: by the time a 4th seed
    // mean is picked, there are 3 existing means, so "nearest" vs "farthest"
    // genuinely diverge (with only 1-2 existing means every point is
    // trivially closest/farthest from the same one). Distinguishes
    // `Math.min(...means.map(...))` from a mutated
    // `Math.max(...means.map(...))` in the k-means++ distance-weighting.
    const vectors = [
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
      [9, 9],
      [9, 9],
      [20, 0],
      [20, 0],
      [20, 0],
    ];

    const membership = fitGmm(vectors, 4, { seed: 0, maxIterations: 1 });

    expectMembershipCloseTo(membership, [
      [0.47503808217916293, 0.015474549754154897, 0.034449285887518964, 0.47503808217916293],
      [0.47503808217916293, 0.015474549754154897, 0.034449285887518964, 0.47503808217916293],
      [0.47503808217916293, 0.015474549754154897, 0.034449285887518964, 0.47503808217916293],
      [0.47503808217916293, 0.015474549754154897, 0.034449285887518964, 0.47503808217916293],
      [0.029879972161842194, 0.9172560686308298, 0.02298398704548589, 0.029879972161842194],
      [0.029879972161842194, 0.9172560686308298, 0.02298398704548589, 0.029879972161842194],
      [0.061977000284747036, 0.02141477570605875, 0.8546312237244473, 0.061977000284747036],
      [0.061977000284747036, 0.02141477570605875, 0.8546312237244473, 0.061977000284747036],
      [0.061977000284747036, 0.02141477570605875, 0.8546312237244473, 0.061977000284747036],
    ]);
  });

  it("falls back to a uniform random pick in k-means++ seeding when every remaining point coincides with an already-chosen mean", () => {
    // Two duplicate-heavy value clusters and k=3: by the time a 3rd seed
    // mean is needed, every point is at distance 0 from one of the first two
    // means (total squared distance is exactly 0) — this exercises the
    // `total === 0` fallback branch in k-means++ seeding rather than the
    // weighted-by-distance selection.
    const vectors = [
      [0, 0],
      [0, 0],
      [0, 0],
      [9, 9],
      [9, 9],
      [9, 9],
    ];

    const membership = fitGmm(vectors, 3, { seed: 1, maxIterations: 1 });

    expectMembershipCloseTo(membership, [
      [0.017668422014048064, 0.9646631559719039, 0.017668422014048064],
      [0.017668422014048064, 0.9646631559719039, 0.017668422014048064],
      [0.017668422014048064, 0.9646631559719039, 0.017668422014048064],
      [0.4954626425778431, 0.009074714844313755, 0.4954626425778431],
      [0.4954626425778431, 0.009074714844313755, 0.4954626425778431],
      [0.4954626425778431, 0.009074714844313755, 0.4954626425778431],
    ]);
  });

  it("does not throw when k-means++ weighted selection is poisoned by a NaN-valued point (falls back to the pre-loop default mean)", () => {
    // A NaN coordinate makes every squared distance -- and hence `total` --
    // NaN, so the weighted-selection loop's `target <= 0` check is never
    // true (NaN comparisons are always false) and the loop runs to
    // completion without ever breaking. That exercises the PRE-LOOP
    // `chosen = vectors[n - 1]!` default rather than an early-break
    // assignment. Distinguishes that default index (`n - 1`, a real vector)
    // from a corrupted one (e.g. `n + 1`, out of array bounds): an
    // out-of-bounds `chosen` would be `undefined`, and the following
    // `chosen.slice()` would throw instead of returning a membership
    // matrix.
    const vectors = [
      [0, 0],
      [Number.NaN, 0],
      [10, 10],
    ];

    expect(() => fitGmm(vectors, 2, { maxIterations: 1 })).not.toThrow();
  });

  it("reseeds a component that collapses to zero effective members instead of leaving it stuck with an undefined mean/variance (EM degeneracy guard)", () => {
    // 6 components competing over 3 tight, well-separated clusters with an
    // extreme varianceFloor sharpens the E-step into near-winner-take-all
    // responsibilities; over enough iterations one component genuinely
    // receives EXACTLY zero effective responsibility (not just a tiny one)
    // from every point, hitting the `nc > 0` -> else-branch reseed path for
    // BOTH mean and variance. Without those reseed branches, dividing by
    // nc=0 poisons that component's mean/variance with NaN, which then
    // poisons every subsequent E-step for every point (found by an
    // exhaustive differential search across seed/k/varianceFloor
    // combinations against the real fitGmm build -- this collapse is
    // genuinely reachable, not just theoretically possible).
    const vectors = [
      [0, 0],
      [0.01, 0],
      [0, 0.01],
      [10, 10],
      [10.01, 10],
      [10, 10.01],
      [-10, 10],
      [-10.01, 10],
      [-10, 10.01],
    ];

    const membership = fitGmm(vectors, 6, { seed: 2026, varianceFloor: 5e-324 });

    for (const row of membership) {
      for (const p of row) {
        expect(Number.isFinite(p)).toBe(true);
      }
    }
  });

  it("reseeds a collapsed component from a genuinely random point, not a fixed index or the [0,...,0] default (`Math.floor(random() * n)`, not `random() / n` or a no-op)", () => {
    // Same collapse mechanism as the previous test, but this assertion
    // targets the reseed VALUE itself, not just its finiteness: leaving a
    // collapsed component's mean untouched (a no-op reseed) or always
    // reseeding from index 0 (`Math.floor(random() / n)` always floors to 0
    // for n > 1, since random() < 1) is still perfectly FINITE -- it just
    // silently reseeds from the wrong point, which the previous test's
    // Number.isFinite check can't see. Component 4 collapses on some
    // iteration here and is reseeded; its lingering (tiny but nonzero)
    // responsibility for the third cluster's points is sensitive to
    // exactly which point it was reseeded from. Compared in log-space
    // (values are deep in underflow-adjacent territory, same rationale as
    // expectMembershipLogCloseTo above) against the golden value computed
    // once from this module's real implementation.
    const vectors = [
      [0, 0],
      [0.01, 0],
      [0, 0.01],
      [10, 10],
      [10.01, 10],
      [10, 10.01],
      [-10, 10],
      [-10.01, 10],
      [-10, 10.01],
    ];

    const membership = fitGmm(vectors, 6, { seed: 751, varianceFloor: 5e-324 });
    const cell = membership[6]![4]!;

    expect(Math.abs(Math.log(cell) - Math.log(1.5732588982386583e-16))).toBeLessThan(0.5);
  });

  it("lets an ambiguous boundary point side with the more heavily-weighted cluster's component (distinguishes the weight floor's Math.max from Math.min)", () => {
    // A point roughly equidistant between two clusters starts genuinely
    // ambiguous; after enough EM iterations, which cluster it settles
    // toward is swayed by the components' relative mixture weights. A
    // mutated `Math.min(nc / n, Number.EPSILON)` collapses every
    // non-negligible component's weight down to the same tiny EPSILON
    // (since nc/n is virtually always >= EPSILON for any component that
    // owns real points), erasing the size-based tie-break the un-mutated
    // `Math.max` floor preserves -- flipping which component the boundary
    // point ultimately joins.
    const vectors = [
      [0, 0],
      [0.1, 0.1],
      [-0.1, 0],
      [10, 10],
      [10.1, 9.9],
      [9.9, 10.1],
      [5, 5],
    ];

    const membership = fitGmm(vectors, 2, { seed: 1, maxIterations: 10 });
    const boundaryPoint = membership[6]!;
    const clusterBPoint = membership[3]!;

    expect(argmax(boundaryPoint)).toBe(argmax(clusterBPoint));
  });

  it("re-estimates mixture weights via nc/n, not nc*n", () => {
    // Same collapse-prone setup as the degeneracy-guard test above (6
    // components, 3 tight clusters, tiny varianceFloor) but a milder
    // varianceFloor and k=4: components end up with small but genuinely
    // differentiated effective counts across iterations, where nc/n and
    // nc*n interact differently with the `Number.EPSILON` weight floor and
    // diverge into a different final hard assignment for one point (found
    // via differential search against the real fitGmm build).
    const vectors = [
      [0, 0],
      [0.01, 0],
      [0, 0.01],
      [10, 10],
      [10.01, 10],
      [10, 10.01],
      [-10, 10],
      [-10.01, 10],
      [-10, 10.01],
    ];

    const membership = fitGmm(vectors, 4, { seed: 5, varianceFloor: 1e-150 });

    expect(membership[3]).toEqual([0, 1, 0, 0]);
  });
});

describe("mulberry32", () => {
  it("produces the exact deterministic sequence for seed 42", () => {
    const random = mulberry32(42);

    expect(random()).toBeCloseTo(0.6011037519201636, 12);
    expect(random()).toBeCloseTo(0.44829055899754167, 12);
    expect(random()).toBeCloseTo(0.8524657934904099, 12);
    expect(random()).toBeCloseTo(0.6697340414393693, 12);
  });

  it("produces a different exact deterministic sequence for seed 0", () => {
    const random = mulberry32(0);

    expect(random()).toBeCloseTo(0.26642920868471265, 12);
    expect(random()).toBeCloseTo(0.0003297457005828619, 12);
    expect(random()).toBeCloseTo(0.2232720274478197, 12);
  });

  it("returns values in [0, 1)", () => {
    const random = mulberry32(999);

    for (let i = 0; i < 100; i++) {
      const value = random();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});
