// A3 fix: map bare workspace specifiers (`from "@scope/pkg"`) to packages through manifest `name`s, so
// package-level import edges, the package dependency graph and barrel-vs-deep import discipline are measured.
// Generic: any monorepo whose packages have a `package.json` `name`; relative cross-package imports are handled too.
// Pure and order-independent. No resolver involved (the per-file resolver cannot see workspace names).
import { checkManifestSizeCap, DEFAULT_MAX_MANIFEST_BYTES } from "@knowhow/code-analysis";

import { MAX_STRING_CHARS } from "./caps.js";
import type { LayerEdge, MeasuredItem, PackageGraph, RepoFile } from "./dtos.js";
import { isTestPath, packageRootsFrom } from "./layering.js";

export interface WorkspacePackage {
  name: string;
  /** Package root directory (`.` for the repo root). */
  root: string;
  /** Extension-less entry file stems relative to the repo root, e.g. `packages/a/src/index`. */
  entryStems: string[];
  /** Public subpath exports from the manifest `exports` map: exact subpaths or `prefix*` patterns, e.g. `./sub`. */
  exportedSubpaths: string[];
  /** Dependency names from `dependencies`, `devDependencies`, `peerDependencies` and `optionalDependencies`, distinct, sorted. */
  dependencies: string[];
  /** True when any dependency uses the `workspace:` protocol. */
  hasWorkspaceProtocol: boolean;
}

const EXT = /\.(d\.ts|d\.mts|tsx?|mts|cts|jsx?|mjs|cjs)$/;
const stripExt = (p: string): string => p.replace(EXT, "");
const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function stringLeaves(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  if (depth > 4 || !value || typeof value !== "object") return [];
  return Object.values(value as Record<string, unknown>).flatMap((v) => stringLeaves(v, depth + 1));
}

function joinPath(root: string, rel: string): string {
  return normalize(root === "." ? rel : `${root}/${rel}`) ?? rel;
}

/** Collapses `.`/`..` segments; null when the path climbs above the repo root. */
export function normalize(path: string): string | null {
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
}

const isObjectRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function parseManifest(content: string): Record<string, unknown> | undefined {
  try {
    const pkg: unknown = JSON.parse(content);
    return isObjectRecord(pkg) ? pkg : undefined;
  } catch {
    return undefined;
  }
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

function collectDependencies(pkg: Record<string, unknown>): { dependencies: string[]; hasWorkspaceProtocol: boolean } {
  const dependencies = new Set<string>();
  let hasWorkspaceProtocol = false;
  for (const field of DEPENDENCY_FIELDS) {
    const block = field === "dependencies" ? pkg.dependencies : field === "devDependencies" ? pkg.devDependencies : field === "peerDependencies" ? pkg.peerDependencies : pkg.optionalDependencies;
    if (!isObjectRecord(block)) continue;
    for (const [dep, range] of Object.entries(block)) {
      dependencies.add(dep);
      if (typeof range === "string" && range.startsWith("workspace:")) hasWorkspaceProtocol = true;
    }
  }
  return { dependencies: [...dependencies].sort(byString), hasWorkspaceProtocol };
}

function manifestToPackage(path: string, pkg: Record<string, unknown>, name: string): WorkspacePackage {
  const root = path.split("/").slice(0, -1).join("/") || ".";
  const exportsField = pkg.exports;
  const dot = isObjectRecord(exportsField) ? exportsField["."] : exportsField;
  const declared = [pkg.main, pkg.module, pkg.types, pkg.source, ...stringLeaves(dot)].filter((v): v is string => typeof v === "string");
  const stems = new Set(declared.map((p) => stripExt(joinPath(root, p))));
  for (const d of ["index", "src/index", "lib/index"]) stems.add(joinPath(root, d));
  const subpaths = isObjectRecord(exportsField) ? Object.keys(exportsField).filter((k) => k.startsWith("./") && k !== "./package.json") : [];
  return { name, root, entryStems: [...stems].sort(byString), exportedSubpaths: subpaths.sort(byString), ...collectDependencies(pkg) };
}

/** Reads every `package.json` that has content and a string `name`. Malformed or oversized manifests give no package. */
export function workspacePackagesFrom(files: readonly RepoFile[]): WorkspacePackage[] {
  const out: WorkspacePackage[] = [];
  for (const file of [...files].sort((a, b) => byString(a.path, b.path))) {
    if (file.content === undefined || (file.path !== "package.json" && !file.path.endsWith("/package.json"))) continue;
    if (!checkManifestSizeCap(file.content, DEFAULT_MAX_MANIFEST_BYTES).withinCap) continue;
    const pkg = parseManifest(file.content);
    if (pkg === undefined || typeof pkg.name !== "string" || pkg.name === "") continue;
    out.push(manifestToPackage(file.path, pkg, pkg.name));
  }
  return out;
}

// ---- units: workspace packages, not directory guesses ------------------------------------------------------

const LEADING_DOT_SLASH = /^\.\//;
const TRAILING_SLASHES = /\/+$/;
const REGEXP_SPECIALS = /[.+?^${}()|[\]\\]/g;
const YAML_PACKAGES_KEY = /^packages\s*:/;
const YAML_TOP_LEVEL = /^\S/;
const YAML_LIST_ITEM = /^\s*-\s*(["']?)([^"'#]+?)\1\s*(#.*)?$/;

function globToRegExp(glob: string): RegExp {
  const g = glob.replace(LEADING_DOT_SLASH, "").replace(TRAILING_SLASHES, "");
  const body = g
    .split("**")
    .map((part) => part.split("*").map((x) => x.replace(REGEXP_SPECIALS, "\\$&")).join("[^/]*"))
    .join(".*");
  return new RegExp(`^${body}$`);
}

/** Workspace globs from a root `pnpm-workspace.yaml` (`packages:` list) and root `package.json` `workspaces`. */
function workspaceGlobs(files: readonly RepoFile[]): string[] {
  const globs: string[] = [];
  const yaml = files.find((f) => f.path === "pnpm-workspace.yaml")?.content;
  if (yaml !== undefined && yaml.length <= DEFAULT_MAX_MANIFEST_BYTES) {
    let inPackages = false;
    for (const line of yaml.split("\n")) {
      if (YAML_PACKAGES_KEY.test(line)) inPackages = true;
      else if (YAML_TOP_LEVEL.test(line)) inPackages = false;
      else {
        const m = inPackages ? YAML_LIST_ITEM.exec(line) : null;
        if (m) globs.push((m.at(2) ?? "").trim());
      }
    }
  }
  const root = files.find((f) => f.path === "package.json")?.content;
  if (root !== undefined && checkManifestSizeCap(root, DEFAULT_MAX_MANIFEST_BYTES).withinCap) {
    try {
      const ws = (JSON.parse(root) as { workspaces?: unknown }).workspaces;
      const list = Array.isArray(ws) ? ws : ws && typeof ws === "object" ? (ws as { packages?: unknown }).packages : undefined;
      if (Array.isArray(list)) globs.push(...list.filter((v): v is string => typeof v === "string"));
    } catch {
      /* malformed root manifest: no globs */
    }
  }
  return globs;
}

/**
 * The repository's package units. With workspace globs (pnpm-workspace.yaml or package.json `workspaces`): the
 * manifest directories they match, plus non-npm manifests (go.mod, composer.json, ...) below the root; the repo root
 * is an aggregate, never a package. Without globs: every manifest directory (nearest-manifest ownership), the root
 * included. Directories with no manifest (reports/, laws/, tools/) are never units.
 */
export function unitRootsFrom(files: readonly RepoFile[]): Set<string> {
  const manifestDirs = packageRootsFrom(files.map((f) => f.path));
  const globs = workspaceGlobs(files);
  if (globs.length === 0) return manifestDirs;
  const positive = globs.filter((g) => !g.startsWith("!")).map(globToRegExp);
  const negative = globs.filter((g) => g.startsWith("!")).map((g) => globToRegExp(g.slice(1)));
  const npmDirs = new Set(files.filter((f) => f.path === "package.json" || f.path.endsWith("/package.json")).map((f) => f.path.split("/").slice(0, -1).join("/") || "."));
  const units = new Set<string>();
  for (const dir of manifestDirs) {
    if (dir === ".") continue;
    if (!npmDirs.has(dir) || (positive.some((r) => r.test(dir)) && !negative.some((r) => r.test(dir)))) units.add(dir);
  }
  return units.size > 0 ? units : manifestDirs;
}

/** Deepest unit root containing `path`, or null when no unit owns it (a stray top-level directory is no package). */
export function unitOf(path: string, roots: ReadonlySet<string>): string | null {
  const segments = path.split("/").slice(0, -1);
  for (let depth = segments.length; depth >= 1; depth--) {
    const dir = segments.slice(0, depth).join("/");
    if (roots.has(dir)) return dir;
  }
  return roots.has(".") ? "." : null;
}

interface AliasConfig {
  dir: string;
  baseDir: string;
  patterns: { prefix: string; suffix: string | null; targets: string[] }[];
}

const JSONC_COMMENTS = /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const TRAILING_COMMA = /,(\s*[}\]])/g;

/** tsconfig `paths` aliases per config directory. `extends` is not followed (shortcut: nearest config only). */
export function tsconfigAliasesFrom(files: readonly RepoFile[]): AliasConfig[] {
  const out: AliasConfig[] = [];
  for (const f of [...files].sort((a, b) => byString(a.path, b.path))) {
    if (f.content === undefined || !/(^|\/)tsconfig[^/]*\.json$/.test(f.path) || !checkManifestSizeCap(f.content, DEFAULT_MAX_MANIFEST_BYTES).withinCap) continue;
    let cfg: { compilerOptions?: { baseUrl?: unknown; paths?: unknown } };
    try {
      const text = f.content.replace(JSONC_COMMENTS, (_m, str: string | undefined) => str ?? "").replace(TRAILING_COMMA, "$1");
      cfg = JSON.parse(text) as typeof cfg;
    } catch {
      continue;
    }
    const paths = cfg.compilerOptions?.paths;
    if (!paths || typeof paths !== "object") continue;
    const dir = f.path.split("/").slice(0, -1).join("/") || ".";
    const baseDir = joinPath(dir, typeof cfg.compilerOptions?.baseUrl === "string" ? cfg.compilerOptions.baseUrl : ".");
    const patterns = Object.entries(paths as Record<string, unknown>).flatMap(([k, v]) => {
      const targets = Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
      const star = k.indexOf("*");
      return targets.length === 0 ? [] : [{ prefix: star < 0 ? k : k.slice(0, star), suffix: star < 0 ? null : k.slice(star + 1), targets }];
    });
    if (patterns.length > 0) out.push({ dir, baseDir, patterns });
  }
  return out;
}

export interface SpecifierContext {
  roots: ReadonlySet<string>;
  byName: WorkspacePackage[];
  byRoot: Map<string, WorkspacePackage>;
  aliases: AliasConfig[];
}

export function specifierContext(files: readonly RepoFile[], roots: ReadonlySet<string>, packages: readonly WorkspacePackage[]): SpecifierContext {
  return {
    roots,
    // Longest name first so `@a/b-extra` is never taken for `@a/b`.
    byName: [...packages].sort((a, b) => b.name.length - a.name.length || byString(a.name, b.name)),
    byRoot: new Map(packages.map((p) => [p.root, p] as const)),
    aliases: tsconfigAliasesFrom(files),
  };
}

const DEFAULT_ENTRY_STEMS = ["index", "src/index", "lib/index"];

function reachesEntry(ctx: SpecifierContext, unit: string, target: string): boolean {
  const stems = ctx.byRoot.get(unit)?.entryStems ?? DEFAULT_ENTRY_STEMS.map((d) => joinPath(unit, d));
  const stem = stripExt(target);
  return target === unit || stems.includes(stem) || stems.includes(`${target}/index`);
}

export interface ResolvedSpecifier {
  toUnit: string;
  via: "workspace-name" | "relative" | "alias";
  viaEntry: boolean;
}

/**
 * Package unit a specifier points at, and whether it reaches the unit's public entry. Null for external modules,
 * unresolvable paths and targets no unit owns. A tsconfig `paths` alias is judged by where it actually points
 * (entry, declared export, or deeper file), never assumed deep. Self-package targets are returned (callers filter).
 */
export function resolveSpecifier(fromPath: string, spec: string, ctx: SpecifierContext): ResolvedSpecifier | null {
  const dir = fromPath.split("/").slice(0, -1).join("/");
  if (spec.startsWith(".")) {
    const target = normalize(dir === "" ? spec : `${dir}/${spec}`);
    if (target === null) return null;
    const toUnit = unitOf(target === "" ? "." : `${target}/x`, ctx.roots);
    return toUnit === null ? null : { toUnit, via: "relative", viaEntry: reachesEntry(ctx, toUnit, target === "" ? "." : target) };
  }
  const pkg = ctx.byName.find((p) => spec === p.name || spec.startsWith(`${p.name}/`));
  if (pkg) {
    const rest = spec.slice(pkg.name.length + 1);
    return { toUnit: pkg.root, via: "workspace-name", viaEntry: rest === "" || exportedSubpath(pkg, rest) };
  }
  // Nearest tsconfig (deepest ancestor directory) that maps the specifier.
  const configs = ctx.aliases.filter((c) => c.dir === "." || fromPath.startsWith(`${c.dir}/`)).sort((a, b) => b.dir.length - a.dir.length);
  for (const c of configs) {
    for (const p of c.patterns) {
      const hit = p.suffix === null ? spec === p.prefix : spec.startsWith(p.prefix) && spec.endsWith(p.suffix) && spec.length >= p.prefix.length + p.suffix.length;
      if (!hit) continue;
      const wild = p.suffix === null ? "" : spec.slice(p.prefix.length, spec.length - p.suffix.length);
      const target = normalize(joinPath(c.baseDir, p.targets[0].replace("*", wild)));
      const toUnit = target === null ? null : unitOf(`${target}/x`, ctx.roots);
      return target === null || toUnit === null ? null : { toUnit, via: "alias", viaEntry: reachesEntry(ctx, toUnit, target) };
    }
  }
  return null;
}

export interface PackageImport {
  fromPath: string;
  fromPackage: string;
  toPackage: string;
  specifier: string;
  /** `workspace-name` for `@scope/pkg[/sub]`, `relative` for `../other-pkg/...`. */
  via: "workspace-name" | "relative" | "alias";
  /** True when the import reaches the package's public entry (or a declared export), false for a deep path. */
  viaEntry: boolean;
}

function exportedSubpath(pkg: WorkspacePackage, rest: string): boolean {
  const sub = `./${rest}`;
  return pkg.exportedSubpaths.some((e) => (e.includes("*") ? sub.startsWith(e.slice(0, e.indexOf("*"))) : e === sub));
}

const REEXPORT = /^\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*["']([^"'\n]+)["']/gm;

/** Cross-package imports of non-test files, distinct per (file, specifier). Self-package and external imports are not edges. */
export function classifyPackageImports(files: readonly RepoFile[], roots: ReadonlySet<string>, packages: readonly WorkspacePackage[]): PackageImport[] {
  const ctx = specifierContext(files, roots, packages);
  const out = new Map<string, PackageImport>();
  for (const file of [...files].sort((a, b) => byString(a.path, b.path))) {
    if (!file.analysis || isTestPath(file.path)) continue;
    const fromPackage = unitOf(file.path, roots);
    if (fromPackage === null) continue;
    // The parser's import list omits `export { x } from "m"` / `export * from "m"` re-exports, which are real
    // dependencies (a barrel re-exporting another package): add them from the text of the file.
    const specifiers = new Set(file.analysis.imports.map((i) => i.fromModule));
    if (file.content !== undefined && file.content.length <= MAX_STRING_CHARS) for (const m of file.content.matchAll(REEXPORT)) specifiers.add(m[1]);
    for (const specifier of specifiers) {
      const r = resolveSpecifier(file.path, specifier, ctx);
      if (!r || r.toUnit === fromPackage) continue;
      out.set(`${file.path}\0${specifier}`, { fromPath: file.path, fromPackage, toPackage: r.toUnit, specifier, via: r.via, viaEntry: r.viaEntry });
    }
  }
  return [...out.values()].sort((a, b) => byString(a.fromPath, b.fromPath) || byString(a.specifier, b.specifier));
}

/** File -> package edges (one per file and imported package), the unit R2/R11 count at package level. */
export function packageEdgesFrom(imports: readonly PackageImport[]): LayerEdge[] {
  return imports.map((i) => ({ fromPath: i.fromPath, toPath: i.toPackage, from: i.fromPackage, to: i.toPackage }));
}

function popScc(stack: string[], onStack: Set<string>, root: string): string[] {
  const scc: string[] = [];
  let w: string;
  do {
    w = stack.pop() ?? root;
    onStack.delete(w);
    scc.push(w);
  } while (w !== root);
  return scc;
}

/** Package dependency graph with cycles (Tarjan SCCs of two or more packages). */
export function computePackageGraph(edges: readonly LayerEdge[], allPackages: number): PackageGraph {
  const adj = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.from === e.to) continue;
    const out = adj.get(e.from) ?? new Set<string>();
    adj.set(e.from, out);
    out.add(e.to);
    if (!adj.has(e.to)) adj.set(e.to, new Set());
  }
  let counter = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const visit = (v: string): void => {
    index.set(v, counter);
    low.set(v, counter++);
    stack.push(v);
    onStack.add(v);
    for (const w of [...(adj.get(v) ?? [])].sort(byString)) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0));
      } else if (onStack.has(w)) low.set(v, Math.min(low.get(v) ?? 0, index.get(w) ?? 0));
    }
    if (low.get(v) === index.get(v)) {
      const scc = popScc(stack, onStack, v);
      if (scc.length > 1) cycles.push(scc.sort(byString));
    }
  };
  for (const v of [...adj.keys()].sort(byString)) if (!index.has(v)) visit(v);
  const pairs = [...adj.values()].reduce((n, s) => n + s.size, 0);
  return { packages: allPackages, edges: pairs, cycles: cycles.sort((a, b) => byString(a[0], b[0])) };
}

/** Import boundary discipline: share of cross-package imports through the package's public entry, and of imported packages never deep-imported. */
export function measureImportBoundary(imports: readonly PackageImport[]): MeasuredItem[] {
  if (imports.length === 0) return [];
  const deep = imports.filter((i) => !i.viaEntry);
  const imported = new Set(imports.map((i) => i.toPackage));
  const deepTargets = new Set(deep.map((i) => i.toPackage));
  return [
    {
      id: "import-boundary:cross-package-via-entry",
      label: "cross-package imports (distinct file and specifier) that reach the imported package through its public entry",
      numerator: imports.length - deep.length,
      denominator: imports.length,
      examples: deep.map((i) => `${i.fromPath} -> ${i.specifier}`).slice(0, 5),
    },
    {
      id: "import-boundary:imported-packages-never-deep-imported",
      label: "imported packages that no other package reaches through a deep path",
      numerator: imported.size - deepTargets.size,
      denominator: imported.size,
      examples: [...deepTargets].sort(byString).slice(0, 5),
    },
  ];
}
