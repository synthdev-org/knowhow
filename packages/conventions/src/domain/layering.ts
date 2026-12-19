// R2 helpers and `computeLayering`. Units are chosen by the caller: `packageOf` for cross-package
// edges (R11's denominator), `layerOf` for the domain/app/adapters directories inside packages.
import type { LayerEdge, LayeringPair, LayeringResult } from "./dtos.js";

const MANIFEST_BASENAMES = new Set(["package.json", "go.mod", "composer.json", "pom.xml", "pyproject.toml", "Cargo.toml", "build.gradle", "build.gradle.kts"]);

/**
 * Test, fixture and test-support files cross layers by design and are never layering or idiom evidence.
 * Generic across ecosystems: `.test.`/`.spec.` suffixes, Go `_test.go`, Python `test_*.py`/`*_test.py`,
 * JVM/PHP `*Test.java|kt|php`, and `__tests__`, `tests`, `test`, `testing`, `fixtures`, `__mocks__` directories.
 */
export function isTestPath(path: string): boolean {
  return /\.(test|spec)\.[mc]?[jt]sx?$|_test\.go$|(^|\/)test_[^/]*\.py$|_test\.py$|Tests?\.(java|kt|php)$|(^|\/)(__tests__|__fixtures__|__mocks__|__snapshots__|tests?|testing|test-fixtures?|fixtures)\//.test(path);
}

/** Directories that contain a manifest: the package roots (`.` for the repo root). */
export function packageRootsFrom(paths: readonly string[]): Set<string> {
  const roots = new Set<string>();
  for (const path of paths) {
    const segments = path.split("/");
    if (MANIFEST_BASENAMES.has(segments[segments.length - 1] ?? "")) roots.add(segments.slice(0, -1).join("/") || ".");
  }
  return roots;
}

/** Deepest manifest directory containing `path`; else the first directory segment; else `.`. */
export function packageOf(path: string, roots: ReadonlySet<string>): string {
  const segments = path.split("/").slice(0, -1);
  for (let depth = segments.length; depth >= 1; depth--) {
    const dir = segments.slice(0, depth).join("/");
    if (roots.has(dir)) return dir;
  }
  // The repo-root manifest only owns files that no deeper manifest or top-level directory claims.
  return segments[0] ?? ".";
}

/** First directory segment below the package root, skipping a leading `src`/`lib`; `.` when the file sits directly in it. */
export function layerOf(path: string, pkg: string): string {
  const rest = (pkg === "." ? path : path.slice(pkg.length + 1)).split("/");
  const dirs = rest.slice(0, -1);
  if (dirs[0] === "src" || dirs[0] === "lib") dirs.shift();
  return dirs[0] ?? ".";
}

// shortcut: units are package-manifest directories; a monorepo with no manifests per package collapses to
// top-level directories. Upgrade by passing explicit package roots if the spike shows it matters.

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function computeLayering(edges: readonly LayerEdge[]): LayeringResult {
  // Distinct file-to-file edges between different units; a self-import (same unit) is no edge.
  const distinct = new Map<string, LayerEdge>();
  for (const edge of edges) {
    if (edge.from !== edge.to) distinct.set(`${edge.fromPath}\0${edge.toPath}`, edge);
  }

  const pairs = new Map<string, { a: string; b: string; ab: string[]; ba: string[] }>();
  for (const edge of distinct.values()) {
    const [a, b] = edge.from < edge.to ? [edge.from, edge.to] : [edge.to, edge.from];
    const key = `${a}\0${b}`;
    const pair = pairs.get(key) ?? { a, b, ab: [], ba: [] };
    (edge.from === a ? pair.ab : pair.ba).push(edge.fromPath);
    pairs.set(key, pair);
  }

  let violations = 0;
  const out: LayeringPair[] = [];
  for (const { a, b, ab, ba } of pairs.values()) {
    const aToB = ab.length;
    const bToA = ba.length;
    let relation: LayeringPair["relation"];
    let dominant: LayeringPair["dominant"];
    let pairViolations = 0;
    let minority: string[] = [];
    if (aToB > 0 && bToA > 0) {
      if (aToB === bToA) {
        relation = "mutual";
      } else {
        relation = "dominant";
        dominant = aToB > bToA ? "a->b" : "b->a";
        pairViolations = Math.min(aToB, bToA);
        minority = aToB > bToA ? ba : ab;
      }
    } else {
      relation = "one-way";
      dominant = aToB > 0 ? "a->b" : "b->a";
    }
    violations += pairViolations;
    out.push({ a, b, aToB, bToA, relation, ...(dominant ? { dominant } : {}), violations: pairViolations, examples: [...new Set(minority)].sort(byString).slice(0, 3) });
  }
  out.sort((x, y) => byString(x.a, y.a) || byString(x.b, y.b));
  return { crossUnitEdges: distinct.size, violations, violationShare: distinct.size === 0 ? 0 : violations / distinct.size, pairs: out };
}
