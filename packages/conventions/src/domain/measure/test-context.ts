// Test helper for measure modules: builds the same `MeasureContext` the build stage builds, from plain `RepoFile`s, using the real
// derivation functions (no fakes: package roots, workspace packages, imports, layering and the package graph are pure). Test-only; never
// imported by production code.
import type { LayerEdge, MeasuredItem, RepoFile } from "../dtos.js";
import { computeLayering, isTestPath, layerOf } from "../layering.js";
import { classifyPackageImports, computePackageGraph, packageEdgesFrom, unitOf, unitRootsFrom, workspacePackagesFrom } from "../workspace-packages.js";
import type { MeasureContext } from "./module.js";
import { buildRepoView } from "./repo-view.js";

function addEdge(e: { fromPath: string; toPath: string }, units: ReturnType<typeof unitRootsFrom>, packageEdges: LayerEdge[], layerEdges: LayerEdge[]): void {
  if (isTestPath(e.fromPath) || isTestPath(e.toPath)) return;
  const from = unitOf(e.fromPath, units);
  const to = unitOf(e.toPath, units);
  if (from === null || to === null) return;
  packageEdges.push({ fromPath: e.fromPath, toPath: to, from, to });
  if (from === to) layerEdges.push({ ...e, from: layerOf(e.fromPath, from), to: layerOf(e.toPath, to) });
}

/**
 * `layerEdges` are file-to-file edges (`fromPath`/`toPath`) between files of one package, the resolver's output in production; pass
 * them when a module reads `layerLayering`. Package edges come from the files' own `analysis.imports` specifiers.
 */
export function testContext(files: readonly RepoFile[], options: { layerEdges?: readonly { fromPath: string; toPath: string }[]; earlier?: ReadonlyMap<string, readonly MeasuredItem[]> } = {}): MeasureContext {
  const units = unitRootsFrom(files);
  const workspacePackages = workspacePackagesFrom(files);
  const workspaceImports = classifyPackageImports(files, units, workspacePackages);
  const packageEdges: LayerEdge[] = packageEdgesFrom(workspaceImports);
  const layerEdges: LayerEdge[] = [];
  for (const e of options.layerEdges ?? []) addEdge(e, units, packageEdges, layerEdges);
  return {
    view: buildRepoView(files, units),
    units,
    workspacePackages,
    workspaceImports,
    packageEdges,
    packageLayering: computeLayering(packageEdges),
    layerLayering: computeLayering(layerEdges),
    packageGraph: computePackageGraph(packageEdges, units.size),
    earlier: options.earlier ?? new Map(),
  };
}
