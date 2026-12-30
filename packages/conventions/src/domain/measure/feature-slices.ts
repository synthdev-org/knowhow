// Entry 7 `feature-slices` (plan-conventions-pattern-catalog.md, Phase 4 Wave C): vertical-slice / feature folders. A feature root is a directory named
// `features`, `modules`, `slices`, `domains`, `contexts` or `bounded-contexts` at depth <= 3 with >= 3 child directories that hold non-test JS/TS source;
// each such child is a feature. Independent of package units, so a single-package app works. Deterministic; names for layers and tests, relative import
// specifiers for the cross-feature items. agent-assessed 2026-12-19; owner may overrule.
// Limits: JS/TS only (other languages give no item); only relative specifiers are resolved (no tsconfig `paths`, no `extends`), so alias imports between
// features are not edges; Angular/Nest `modules` directories match (the sentences stay true of them); `domains` is ambiguous; a root nested inside another
// root's feature is ignored (the outer root wins); a parse-failed file is excluded from the import items, never counted as a non-match.
import type { MeasuredItem } from "../dtos.js";
import { computeLayering } from "../layering.js";
import { normalize } from "../workspace-packages.js";
import type { ClaimTemplate, MeasureContext, MeasureModule } from "./module.js";
import { getOrSet, byString, isTestSupportPath, item } from "./shared.js";

const ROOT_NAMES = new Set(["features", "modules", "slices", "domains", "contexts", "bounded-contexts"]);
const MAX_ROOT_DEPTH = 3;
const MIN_FEATURES = 3;
const JS_TS = /\.[mc]?[jt]sx?$/;
const LAYER_DIRS = new Set([
  "domain", "app", "application", "adapters", "adapter", "infrastructure", "infra", "ui", "presentation", "api", "services", "service",
  "repositories", "repository", "models", "model", "controllers", "controller", "components", "handlers", "routes", "hooks", "store", "entities", "usecases", "use-cases", "dto", "dtos", "views",
]);
const ROLE_FILE = /\.(controller|service|repository|model|component|handler|route)\.[mc]?[jt]sx?$/;
const EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];

interface Feature {
  dir: string;
  files: string[];
}

const parent = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/")));

/** Features of every outermost feature root, keyed by directory. */
function featuresOf(ctx: MeasureContext): Map<string, Feature> {
  const sources = ctx.view.sources.filter((f) => JS_TS.test(f.path) && !isTestSupportPath(f.path));
  const children = new Map<string, Map<string, string[]>>(); // root -> child dir -> files
  for (const f of sources) {
    const segs = f.path.split("/");
    segs.pop();
    for (let i = 0; i < segs.length - 1 && i < MAX_ROOT_DEPTH; i++) {
      if (!ROOT_NAMES.has(segs[i])) continue;
      const root = segs.slice(0, i + 1).join("/");
      const child = `${root}/${segs[i + 1]}`;
      const byChild = getOrSet(children, root, () => new Map<string, string[]>());
      getOrSet(byChild, child, () => []).push(f.path);
    }
  }
  const roots = [...children].filter(([, c]) => c.size >= MIN_FEATURES).map(([r]) => r).sort(byString);
  const outer = roots.filter((r) => !roots.some((o) => o !== r && r.startsWith(`${o}/`)));
  const out = new Map<string, Feature>();
  for (const r of outer) for (const [dir, files] of (children.get(r) ?? new Map<string, string[]>())) out.set(dir, { dir, files: files.sort(byString) });
  return out;
}

function featureOfPath(path: string, features: ReadonlyMap<string, Feature>): Feature | undefined {
  for (let d = parent(path); d !== ""; d = parent(d)) {
    const hit = features.get(d);
    if (hit) return hit;
  }
  return undefined;
}

/** The repo file a relative specifier points at: the path itself, with a `.js`-style extension mapped to source, or a directory index. */
function resolveRelative(from: string, spec: string, known: ReadonlySet<string>): string | null {
  if (!spec.startsWith(".")) return null;
  const target = normalize(`${parent(from)}/${spec}`);
  if (target === null || target === "") return null;
  const bare = target.replace(/\.[mc]?jsx?$/, "");
  for (const base of new Set([target, bare])) {
    if (known.has(base)) return base;
    for (const e of EXTS) if (known.has(base + e)) return base + e;
  }
  for (const e of EXTS) if (known.has(`${target}/index${e}`)) return `${target}/index${e}`;
  return null;
}

function layerItem(all: Feature[]): MeasuredItem {
  const withLayers = all.filter((f) => {
    const dirs = new Set(f.files.map((p) => p.slice(f.dir.length + 1).split("/")).filter((s) => s.length > 1).map((s) => s[0]).filter((d) => LAYER_DIRS.has(d)));
    const roles = new Set(f.files.flatMap((p) => ROLE_FILE.exec(p.slice(p.lastIndexOf("/") + 1))?.[1] ?? []));
    return dirs.size >= 2 || roles.size >= 2;
  });
  return item("slice:features-with-own-layers", "feature directories with their own layer subdirectories or role-suffixed files", withLayers.length, all.length, all.filter((f) => !withLayers.includes(f)).map((f) => f.dir));
}

function testsItem(ctx: MeasureContext, all: Feature[]): MeasuredItem {
  const withTests = all.filter((f) => ctx.view.tests.some((t) => JS_TS.test(t.path) && t.path.startsWith(`${f.dir}/`)));
  return item("slice:features-with-own-tests", "feature directories with a test file", withTests.length, all.length, all.filter((f) => !withTests.includes(f)).map((f) => f.dir));
}

interface Edge { fromPath: string; toPath: string; from: Feature; to: Feature }

function isSibling(from: Feature, to: Feature | undefined): to is Feature {
  return to !== undefined && to !== from && parent(from.dir) === parent(to.dir);
}

/** Import edges between sibling features: distinct (file, file) pairs, parsed files only, relative specifiers only. */
function siblingEdges(ctx: MeasureContext, features: ReadonlyMap<string, Feature>, known: ReadonlySet<string>): Edge[] {
  const edges: Edge[] = [];
  for (const f of ctx.view.parsedSources) {
    const from = featureOfPath(f.path, features);
    if (!from || !known.has(f.path)) continue;
    const seen = new Set<string>();
    for (const spec of ctx.view.specifiersOf(f)) {
      const target = resolveRelative(f.path, spec, known);
      if (target === null || seen.has(target)) continue;
      const to = featureOfPath(target, features);
      if (!isSibling(from, to)) continue;
      seen.add(target);
      edges.push({ fromPath: f.path, toPath: target, from, to });
    }
  }
  return edges;
}

function edgeItems(edges: Edge[]): MeasuredItem[] {
  const out: MeasuredItem[] = [];
  const viaIndex = edges.filter((e) => parent(e.toPath) === e.to.dir && /^index\.[^.]+$/.test(e.toPath.slice(e.toPath.lastIndexOf("/") + 1)));
  out.push(item("slice:cross-feature-imports-via-feature-index", "imports between sibling features that target the other feature's index file", viaIndex.length, edges.length, edges.filter((e) => !viaIndex.includes(e)).map((e) => `${e.fromPath} -> ${e.toPath}`)));
  const layering = computeLayering(edges.map((e) => ({ fromPath: e.fromPath, toPath: e.toPath, from: e.from.dir, to: e.to.dir })));
  if (layering.pairs.length >= 3) {
    const oneWay = layering.pairs.filter((p) => p.relation === "one-way");
    out.push(item("slice:feature-pairs-with-one-way-imports", "sibling feature pairs that import in one direction only", oneWay.length, layering.pairs.length, layering.pairs.filter((p) => p.relation !== "one-way").map((p) => `${p.a} <-> ${p.b}`)));
  }
  return out;
}

function measure(ctx: MeasureContext): MeasuredItem[] {
  const features = featuresOf(ctx);
  if (features.size < MIN_FEATURES) return [];
  const all = [...features.values()].sort((a, b) => byString(a.dir, b.dir));
  const out = [layerItem(all), testsItem(ctx, all)];
  const edges = siblingEdges(ctx, features, new Set(all.flatMap((f) => f.files)));
  if (edges.length > 0) out.push(...edgeItems(edges));
  return out.sort((a, b) => byString(a.id, b.id));
}

const templates: readonly ClaimTemplate[] = [
  { match: "slice:features-with-own-layers", kind: "slice-layers", title: "Feature slices", subject: "feature directories", rest: "contain their own layer-named subdirectories or role-suffixed files", exampleKind: "exceptions", nonDiscoverable: false },
  { match: "slice:features-with-own-tests", kind: "slice-tests", title: "Feature slices", subject: "feature directories", rest: "contain their own test files", exampleKind: "exceptions", nonDiscoverable: false },
  { match: "slice:cross-feature-imports-via-feature-index", kind: "slice-imports", title: "Feature slices", subject: "imports between sibling feature directories", rest: "go through the other feature's index file", exampleKind: "exceptions", nonDiscoverable: true },
  { match: "slice:feature-pairs-with-one-way-imports", kind: "slice-direction", title: "Feature slices", subject: "pairs of sibling features that import each other at all", rest: "import in one direction only", exampleKind: "exceptions", nonDiscoverable: true },
];

export const featureSlicesModule: MeasureModule = {
  id: "feature-slices",
  family: "slice",
  languages: ["typescript", "javascript"],
  status: "experimental",
  maxItems: 4,
  templates,
  measure,
};
