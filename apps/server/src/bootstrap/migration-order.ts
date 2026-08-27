// Phase 0 D5 (docs/plans/plan-phase-0.md §D5) — migration application order.
//
// Seam L (RESOLVED, docs/plans/plan-seams.md): "Migration order derived
// (topological sort) from the boundary-lint dependency graph; no separate
// hand-maintained third list." tools/module-graph.json is the single source
// of truth for the module dependency graph — the same file the boundary
// linter (.dependency-cruiser.cjs, D6) requires directly. This file derives
// the migration-application order from it rather than hand-maintaining a
// second copy.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** moduleName -> its declared dependency module names (tools/module-graph.json's shape). */
export type ModuleGraph = Record<string, string[]>;

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

// apps/server/src/bootstrap (or apps/server/dist/bootstrap once compiled) is
// 4 directories below the repo root in both cases, so the same relative walk
// works whether this module runs from source (tsx/vitest) or from dist/.
const REPO_ROOT = path.resolve(CURRENT_DIR, "../../../../");
const MODULE_GRAPH_PATH = path.join(REPO_ROOT, "tools/module-graph.json");

/**
 * Load the single-source-of-truth module dependency graph from
 * tools/module-graph.json — the same file the boundary linter reads.
 */
export function loadModuleGraph(): ModuleGraph {
  const raw = readFileSync(MODULE_GRAPH_PATH, "utf-8");
  return JSON.parse(raw) as ModuleGraph;
}

/**
 * Topologically sort a module dependency graph (Kahn's algorithm) so every
 * module appears only after every module it depends on. Deterministic:
 * modules that become ready at the same step are emitted in ascending name
 * order, so sorting the same graph twice always yields the same order.
 *
 * Throws if the graph contains a cycle. spec-modules.md's graph is asserted
 * acyclic (docs/plans/plan-phase-0.md D6) — a cycle here means
 * tools/module-graph.json itself is broken, not that this function should
 * silently guess an order.
 */
export function topologicallySortModules(graph: ModuleGraph): string[] {
  const names = Object.keys(graph).sort((a, b) => a.localeCompare(b));
  const remainingDeps = new Map<string, Set<string>>();
  for (const name of names) {
    remainingDeps.set(name, new Set(graph[name] ?? []));
  }

  const ordered: string[] = [];
  const resolved = new Set<string>();

  while (resolved.size < names.length) {
    const ready = names.filter(
      (name) =>
        !resolved.has(name) &&
        [...(remainingDeps.get(name) ?? [])].every((dep) => resolved.has(dep)),
    );

    if (ready.length === 0) {
      const stuck = names.filter((name) => !resolved.has(name));
      throw new Error(
        `migration-order: cycle detected in module dependency graph among: ${stuck.join(", ")}. ` +
          "spec-modules.md's graph is asserted acyclic — this means the graph passed in is broken.",
      );
    }

    for (const name of ready) {
      ordered.push(name);
      resolved.add(name);
    }
  }

  return ordered;
}

const CONNECTOR_PREFIX = "connectors-";

/**
 * Map a module-graph short name to its package directory, repo-relative from
 * the workspace root. "connectors-x" -> "packages/connectors/x"; every other
 * name -> "packages/<name>". This mirrors tools/boundary-lint-rules.cjs's
 * `dirForModule` rule exactly — duplicated here (rather than imported)
 * because that file is CJS lint tooling and this is the ESM composition-root
 * bootstrap layer; both encode the one-line rule stated in
 * docs/plans/plan-phase-0.md D5's task description, not independently
 * invented conventions.
 */
export function packageDirForModule(shortName: string): string {
  if (shortName.startsWith(CONNECTOR_PREFIX)) {
    return `packages/connectors/${shortName.slice(CONNECTOR_PREFIX.length)}`;
  }
  return `packages/${shortName}`;
}

/**
 * The derived, dependency-ordered list of module short names to apply
 * migrations for, loaded from tools/module-graph.json. This is the function
 * migrate.ts's runner calls — never a hand-maintained ordering list.
 */
export function getOrderedModules(): string[] {
  return topologicallySortModules(loadModuleGraph());
}
