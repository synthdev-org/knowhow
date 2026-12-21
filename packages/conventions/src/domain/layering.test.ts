import { describe, expect, it } from "vitest";

import type { LayerEdge } from "./dtos.js";
import { computeLayering, isTestPath, layerOf, packageOf, packageRootsFrom } from "./layering.js";

const e = (from: string, to: string, n = 1): LayerEdge[] =>
  Array.from({ length: n }, (_, i) => ({ fromPath: `${from}/f${i}.ts`, toPath: `${to}/g${i}.ts`, from, to }));

describe("computeLayering", () => {
  it("reports a one-way dependency with no violation", () => {
    const r = computeLayering(e("app", "domain", 3));
    expect(r.pairs).toEqual([expect.objectContaining({ a: "app", b: "domain", relation: "one-way", dominant: "a->b", violations: 0 })]);
    expect(r.violationShare).toBe(0);
  });

  it("counts the minority direction as violations with example files", () => {
    const r = computeLayering([...e("adapters", "domain", 9), ...e("domain", "adapters", 1)]);
    expect(r.crossUnitEdges).toBe(10);
    expect(r.violations).toBe(1);
    expect(r.violationShare).toBeCloseTo(0.1);
    expect(r.pairs[0]).toMatchObject({ a: "adapters", b: "domain", relation: "dominant", dominant: "a->b", violations: 1, examples: ["domain/f0.ts"] });
  });

  it("reports equal edge counts both ways as mutual with no violations (tie rule)", () => {
    const r = computeLayering([...e("a", "b", 2), ...e("b", "a", 2)]);
    expect(r.pairs[0]).toMatchObject({ relation: "mutual", violations: 0 });
    expect(r.violations).toBe(0);
  });

  it("does not count a self-import as an edge", () => {
    const r = computeLayering(e("domain", "domain", 4));
    expect(r).toEqual({ crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] });
  });

  it("reverses direction when the majority is the other way", () => {
    const r = computeLayering([...e("a", "b", 1), ...e("b", "a", 3)]);
    expect(r.pairs[0]).toMatchObject({ dominant: "b->a", violations: 1 });
  });

  it("dedupes repeated file-to-file edges and ignores edge order", () => {
    const edges = [...e("a", "b", 2), ...e("a", "b", 2), ...e("b", "a", 1)];
    const forward = computeLayering(edges);
    expect(forward.crossUnitEdges).toBe(3);
    expect(computeLayering([...edges].reverse())).toEqual(forward);
  });

  it("has no measurement when there are no edges", () => {
    expect(computeLayering([])).toEqual({ crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] });
  });
});

describe("packageOf / layerOf", () => {
  const roots = packageRootsFrom(["package.json", "packages/a/package.json", "packages/connectors/code/package.json", "apps/x/main.ts"]);

  it("picks the deepest manifest directory, falling back to the top-level directory", () => {
    expect(packageOf("packages/connectors/code/src/domain/x.ts", roots)).toBe("packages/connectors/code");
    expect(packageOf("packages/a/src/app/y.ts", roots)).toBe("packages/a");
    expect(packageOf("apps/x/main.ts", roots)).toBe("apps");
  });

  it("derives the layer below the package root, skipping src", () => {
    expect(layerOf("packages/a/src/domain/ports.ts", "packages/a")).toBe("domain");
    expect(layerOf("packages/a/src/index.ts", "packages/a")).toBe(".");
    expect(layerOf("packages/a/adapters/pg/x.ts", "packages/a")).toBe("adapters");
  });
});

describe("isTestPath", () => {
  it.each(["a/b.test.ts", "a/b.spec.tsx", "a/__tests__/x.ts", "a/__fixtures__/y.ts", "test-fixtures/z.ts", "a/tests/x.ts", "a/testing/in-memory.ts", "a/x_test.go", "a/test_x.py", "a/FooTest.java", "a/__mocks__/m.ts"])("flags %s", (p) => expect(isTestPath(p)).toBe(true));
  it.each(["a/b.ts", "a/contest.ts", "a/fixtures-loader.ts", "a/latest.ts", "a/contest/x.ts"])("does not flag %s", (p) => expect(isTestPath(p)).toBe(false));
});
