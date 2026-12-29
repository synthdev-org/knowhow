// Shared helpers for the measured-convention extractors (`../extract-measured.ts` and every `./*.ts` measure module). MOVED
// out of `extract-measured.ts` unchanged where they existed there (plan-conventions-pattern-catalog.md Phase 1, deliverable 1);
// the additions are marked "added". Pure, order-independent, size-capped: a string over MAX_STRING_CHARS is never scanned and a
// line over MAX_LINE_CHARS is skipped. A wave agent imports from here and never edits this file.

import { MAX_LINE_CHARS, MAX_STRING_CHARS } from "../caps.js";
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { classHierarchy } from "../group-structural-idioms.js";
import { FRAMEWORK_ROUTE_ROLES, ROLE_VOCABULARY } from "./catalogues/roles.js";
import { isTestPath, layerOf } from "../layering.js";
import type { MeasureContext } from "./module.js";
import { resolveSpecifier, specifierContext, unitOf, type SpecifierContext, type WorkspacePackage } from "../workspace-packages.js";

export const MAX_EXAMPLES = 5;
export const MAX_TABLES = 500;
export const SOURCE_EXT = /\.(tsx?|jsx?|mjs|cjs|go|php|py|java|kt)$/;
export const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const stem = (path: string): string => (path.split("/").pop() ?? path).replace(/\.[^.]+$/, "");
export const sorted = <T extends { path: string }>(files: readonly T[]): T[] => [...files].sort((a, b) => byString(a.path, b.path));
export const examples = (xs: Iterable<string>): string[] => [...new Set(xs)].sort(byString).slice(0, MAX_EXAMPLES);
export const item = (id: string, label: string, numerator: number, denominator: number, ex: Iterable<string> = []): MeasuredItem => ({
  id,
  label,
  numerator,
  denominator,
  examples: examples(ex),
});

// ---- roles (T1, T7; agent-assessed 2026-12-19, owner may overrule) -----------------------------------------------------------------

export const MIN_ROLE_PACKAGES = 3;
/** The value under `k`, created with `make` and stored when absent. */
export const getOrSet = <K, V>(m: Map<K, V>, k: K, make: () => V): V => {
  let v = m.get(k);
  if (v === undefined) m.set(k, (v = make()));
  return v;
};
const setFor = <K>(m: Map<K, Set<string>>, k: K): Set<string> => getOrSet(m, k, () => new Set<string>());
/** The distinct directory roles of every package (`view.roleOf` over the given files). */
export function rolesByPackage(files: readonly RepoFile[], view: { unitOf(path: string): string | null; roleOf(path: string): string | null }): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const f of files) {
    const pkg = view.unitOf(f.path);
    const role = view.roleOf(f.path);
    if (pkg !== null && role !== null && role !== ".") setFor(out, pkg).add(role);
  }
  return out;
}
/** A package shows layering when it has at least two distinct vocabulary roles, one of them not a framework routing directory. A lone `app/` is a route directory, not a layer. */
export const hasLayeringEvidence = (roles: ReadonlySet<string> | undefined): boolean => {
  const vocab = [...(roles ?? [])].filter((r) => ROLE_VOCABULARY.has(r));
  return vocab.length >= 2 && vocab.some((r) => !FRAMEWORK_ROUTE_ROLES.has(r));
};
/** True when `role` counts as a role FOR `pkg`: a vocabulary name needs the package's layering evidence; any other name is decided at the role level. */
export const roleCountsFor = (role: string, pkg: string, byPackage: ReadonlyMap<string, ReadonlySet<string>>): boolean => !ROLE_VOCABULARY.has(role) || hasLayeringEvidence(byPackage.get(pkg));
/** True when a directory name is an architectural role: in the catalogue vocabulary, or shared by at least MIN_ROLE_PACKAGES packages. A one-package folder name is not. */
export const isArchitecturalRole = (role: string, packagesWithRole: number): boolean => ROLE_VOCABULARY.has(role) || packagesWithRole >= MIN_ROLE_PACKAGES;

/** True when `suffix` is the singular or a stem of the role directory name: a case-insensitive common prefix of 4+ characters, or equal to the singularised role. */
export function restatesDirectoryName(role: string, suffix: string): boolean {
  const r = role.toLowerCase();
  const x = suffix.toLowerCase();
  if (r === "" || x === "") return false;
  const singular = r.endsWith("ies") ? `${r.slice(0, -3)}y` : r.endsWith("s") ? r.slice(0, -1) : r;
  if (x === r || x === singular) return true;
  let i = 0;
  while (i < r.length && i < x.length && r.charAt(i) === x.charAt(i)) i++;
  return i >= 4;
}

/** For a categorical partition the modal cell is the claim; the complement of a cell restates it (T3). Ties go to the lexicographically first key. */
export function modalCell(counts: ReadonlyMap<string, number>, minShare = 0.5): { key: string; n: number; total: number } | undefined {
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  const best = [...counts].sort((a, b) => b[1] - a[1] || byString(a[0], b[0]))[0];
  return total > 0 && best[1] * 2 >= total * (minShare * 2) ? { key: best[0], n: best[1], total } : undefined;
}

/** Marks an item whose fact a manifest, the tree or file names already predict (see module.ts, "nonDiscoverable derivation"). */
export const discoverable = (i: MeasuredItem): MeasuredItem => ({ ...i, discoverable: true });

/**
 * added (FLAG-1): true when, for every package owning a file of `bucket`, "the manifest declares one of `libNames`" equals "a bucket file of
 * that package imports one of them" (exact name or a subpath). Then the manifest alone predicts the item and it is discoverable. A file no
 * package owns, or an owner with no readable manifest entry, is not predicted (false).
 */
export function manifestPredictsImports(ctx: MeasureContext, bucket: readonly RepoFile[], libNames: readonly string[]): boolean {
  const isLib = (spec: string): boolean => libNames.some((l) => spec === l || spec.startsWith(`${l}/`));
  const owners = new Map<string, boolean>();
  for (const f of bucket) {
    const owner = ctx.view.unitOf(f.path);
    if (owner === null) return false;
    owners.set(owner, (owners.get(owner) ?? false) || ctx.view.specifiersOf(f).some(isLib));
  }
  for (const [owner, imports] of owners) {
    const pkg = ctx.workspacePackages.find((p) => p.root === owner);
    if (!pkg || pkg.dependencies.some(isLib) !== imports) return false;
  }
  return true;
}

export const isSource = (f: RepoFile): boolean => SOURCE_EXT.test(f.path) && !isTestPath(f.path);

/** Content lines safe to scan: the file is size-capped, over-long lines and comment lines are skipped. */
export function* scanLines(file: RepoFile, allowSql = false): Generator<string> {
  const content = file.content;
  if (content === undefined || content.length > MAX_STRING_CHARS) return;
  if (!allowSql && !SOURCE_EXT.test(file.path)) return;
  for (const line of content.split("\n")) {
    if (line.length > MAX_LINE_CHARS || /^\s*(\/\/|\*|\/\*|#|--)/.test(line)) continue;
    yield line;
  }
}


// ---- SQL ---------------------------------------------------------------------------------------------

export const CREATE_TABLE = /\bCREATE\s+(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?[\w]+"?\.)?"?([A-Za-z_]\w*)"?/gi;

/** Comments are removed so a prose word in one ("cursor into page") is never read as SQL. Block comments first, then whole-line `//`, `*`, `--`, `#`. */
export const stripComments = (text: string): string =>
  text
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l)) // whole-line `//` first, so a `/*` inside one (a glob in prose) never opens a block comment that swallows real code
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => l.length <= MAX_LINE_CHARS && !/^\s*(\/\/|\*|#|--)/.test(l))
    .join("\n");

/** `.sql` files are SQL throughout; in source files only the text of string/template literals can be SQL. */
export const LITERAL = /`(?:[^`\\]|\\[\s\S])*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;
export function sqlTexts(file: RepoFile): string[] {
  const content = file.content;
  if (content === undefined || content.length > MAX_STRING_CHARS) return [];
  const text = stripComments(content);
  return file.path.endsWith(".sql") ? [text] : text.match(LITERAL) ?? [];
}


// ---- environment reads -------------------------------------------------------------------------------

export const ENV_READS = [
  /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bprocess\.env\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
  /\bos\.Getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g,
  /(?<![.\w])getenv\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\bos\.environ(?:\.get)?\s*[[(]\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\bSystem\.getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g,
];
/** Reads whose variable name is not a literal: the extractor cannot see which variable is read. */
export const ENV_DYNAMIC_READS = [
  /\bprocess\.env\[\s*(?!["'][A-Za-z_][A-Za-z0-9_]*["']\s*\])/g,
  /\bprocess\.env\b(?!\s*[.[])/g, // whole-object use: spread, multi-line destructuring, passed on
  /\bos\.Getenv\(\s*(?!"[A-Za-z_][A-Za-z0-9_]*")/g,
  /(?<![.\w])getenv\(\s*(?!["'][A-Za-z_][A-Za-z0-9_]*["'])/g,
  /\bos\.environ(?:\.get)?\s*[[(]\s*(?!["'][A-Za-z_][A-Za-z0-9_]*["'])/g,
  /\bSystem\.getenv\(\s*(?!"[A-Za-z_][A-Za-z0-9_]*")/g,
];
/** `const { A, B: b } = process.env` on one line: literal reads of A and B. */
export const ENV_DESTRUCTURE = /\{([^{}]*)\}\s*=\s*process\.env\b(?!\s*[.[])/g;


// ---- interface and class declarations ------------------------------------------------------------------

export interface InterfaceDecl {
  name: string;
  path: string;
  pkg: string;
  role: string;
}
export interface ClassDecl {
  name: string;
  path: string;
  pkg: string;
  role: string;
  implementsNames: string[];
  /** Package-qualified keys of the repo-declared interfaces this class implements (`pkg\0name`). */
  implementsKeys: string[];
}

export const key = (pkg: string, name: string): string => `${pkg}\0${name}`;

/**
 * Which package declares `name` as seen from `file`: the file's own package, else the package its import of `name`
 * points at, else the only package declaring it. Null when the name is external, imported from a package that does
 * not declare it, or ambiguous (two packages declare it and nothing says which) - unresolved names are never
 * guessed, so same-named symbols in different packages do not collide.
 */
export function declaringPackage(file: RepoFile, pkg: string, name: string, declaring: ReadonlyMap<string, ReadonlySet<string>>, ctx: SpecifierContext): string | null {
  const pkgs = declaring.get(name);
  if (!pkgs) return null;
  if (pkgs.has(pkg)) return pkg;
  const imp = file.analysis?.imports.find((i) => i.importedName === name);
  if (imp) {
    const r = resolveSpecifier(file.path, imp.fromModule, ctx);
    return r && pkgs.has(r.toUnit) ? r.toUnit : null;
  }
  return pkgs.size === 1 ? ([...pkgs][0] ?? null) : null;
}

export function declarations(files: readonly RepoFile[], roots: ReadonlySet<string>, packages: readonly WorkspacePackage[]): { interfaces: InterfaceDecl[]; classes: ClassDecl[]; ctx: SpecifierContext; ifaceDeclaring: Map<string, Set<string>> } {
  const interfaces: InterfaceDecl[] = [];
  const raw: Omit<ClassDecl, "implementsKeys">[] = [];
  const ctx = specifierContext(files, roots, packages);
  for (const f of sorted(files)) {
    const pkg = unitOf(f.path, roots);
    if (pkg === null || !f.analysis || !isSource(f)) continue;
    const role = layerOf(f.path, pkg);
    for (const u of f.analysis.units) {
      const sym = u.symbol;
      if (!sym) continue;
      if (sym.kind === "interface") interfaces.push({ name: sym.name, path: f.path, pkg, role });
      else if (sym.kind === "class") {
        const implementsNames = classHierarchy(f.path, u.content).filter((h) => h.type === "implements").map((h) => h.value);
        raw.push({ name: sym.name, path: f.path, pkg, role, implementsNames });
      }
    }
  }
  const ifaceDeclaring = new Map<string, Set<string>>();
  for (const i of interfaces) setFor(ifaceDeclaring, i.name).add(i.pkg);
  const byPath = new Map(files.map((f) => [f.path, f] as const));
  const classes = raw.map((c) => ({
    ...c,
    implementsKeys: c.implementsNames.flatMap((n) => {
      const file = byPath.get(c.path);
      const owner = file === undefined ? null : declaringPackage(file, c.pkg, n, ifaceDeclaring, ctx);
      return owner === null ? [] : [key(owner, n)];
    }),
  }));
  return { interfaces, classes, ctx, ifaceDeclaring };
}


/**
 * added (Phase 0 V10): a test path OR test support: `test-support.ts`, `*-test-support.*`, `fake-*` files and `testing`
 * directories, which `isTestPath` misses and which would otherwise be counted as production implementers. `isTestPath` itself
 * is NOT changed (it would change ARM-0 output). Doubles declared inside `*.test.ts` need a class-name-only exception in the
 * one module that wants them (entry 20), not this predicate.
 */
export const isTestSupportPath = (path: string): boolean =>
  isTestPath(path) || /(^|\/)(test-support|testing)(\/|\.[^/]*$|$)/.test(path) || /(^|\/)[^/]*-test-support\.[^/]+$/.test(path) || /(^|\/)fake-[^/]+$/.test(path);

/**
 * added (Phase 0 V1/V3): true when a unit's content declares an exported symbol. A decorated class's content starts with
 * `@Decorator(...)` BEFORE `export`, so a plain `^export` test misses it; leading decorators (with balanced arguments, up to
 * 2,000 characters in all) are skipped first.
 */
export function isExportedUnit(content: string): boolean {
  let i = 0;
  const limit = Math.min(content.length, 2_000);
  for (;;) {
    while (i < limit && /\s/.test(content.charAt(i))) i++;
    if (content.charAt(i) !== "@") break;
    i++;
    while (i < limit && /[\w.$]/.test(content.charAt(i))) i++;
    if (content.charAt(i) === "(") {
      let depth = 0;
      for (; i < limit; i++) {
        if (content.charAt(i) === "(") depth++;
        else if (content.charAt(i) === ")" && --depth === 0) {
          i++;
          break;
        }
      }
      if (depth > 0) return false; // unbalanced or too long: not guessed
    }
  }
  return /^export\b/.test(content.slice(i, i + 16));
}

// Specifier forms the parser's `imports` list omits for TS/JS (Phase 0 V2): side-effect imports, `require`, dynamic `import()`,
// `import x = require()` and re-exports. Anchored on statements; scanned over comment-stripped text so prose in a comment is never a
// specifier, and each statement body is bounded (`{0,2000}`) so a hostile file cannot make the scan quadratic.
const IMPORT_FROM = /^[ \t]*(?:import|export)\s+(?:type\s+)?[\w\s{},*$]{0,2000}?\bfrom\s*["']([^"'\n]+)["']/gm;
const IMPORT_SIDE_EFFECT = /^[ \t]*import\s*["']([^"'\n]+)["']/gm;
const REQUIRE_OR_DYNAMIC = /\b(?:require|import)\(\s*["']([^"'\n]+)["']\s*\)/g;

/**
 * added: every module specifier a TS/JS file's TEXT imports or re-exports (static, type-only, side-effect, re-export, `require`,
 * dynamic `import("lit")`), distinct, in first-seen order. Does not need the file to have parsed, so it is the right source for
 * "imports no third-party module" claims (counting only `analysis.imports` would call a file with `import "reflect-metadata"`
 * pure). A non-literal `require(x)` / `import(x)` is invisible (undercount, to be stated by the caller).
 */
export function textImportSpecifiers(file: RepoFile): string[] {
  const content = file.content;
  if (content === undefined || content.length > MAX_STRING_CHARS || !/\.(tsx?|jsx?|mjs|cjs|mts|cts)$/.test(file.path)) return [];
  const text = stripComments(content);
  const out = new Set<string>();
  for (const re of [IMPORT_FROM, IMPORT_SIDE_EFFECT, REQUIRE_OR_DYNAMIC]) for (const m of text.matchAll(re)) out.add(m.at(1) ?? "");
  return [...out];
}

/**
 * added: every literal environment read in non-test source (one yield per site, after the destructure/regex rules the config
 * extractor has always used). `name` is the variable, or null for a read whose name is not a literal (dynamic).
 */
export function* envReadSites(files: readonly RepoFile[], roots: ReadonlySet<string>): Generator<{ path: string; pkg: string; name: string | null }> {
  for (const f of sorted(files)) {
    if (!isSource(f)) continue;
    const pkg = unitOf(f.path, roots);
    if (pkg === null) continue;
    for (let line of scanLines(f)) {
      for (const m of line.matchAll(ENV_DESTRUCTURE)) {
        for (const part of (m.at(1) ?? "").split(",")) {
          const name = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::|=|$)/.exec(part)?.[1];
          if (name) yield { path: f.path, pkg, name };
        }
      }
      line = line.replace(ENV_DESTRUCTURE, "");
      for (const re of ENV_READS) for (const m of line.matchAll(re)) yield { path: f.path, pkg, name: m.at(1) ?? "" };
      for (const re of ENV_DYNAMIC_READS) for (const _m of line.matchAll(re)) yield { path: f.path, pkg, name: null };
    }
  }
}

/** added (extracted from `measureDataOwnership`): which packages create which SQL table (`CREATE TABLE` in non-test `.sql` files; name-based, lower-cased). */
export function creatorsOf(files: readonly RepoFile[], roots: ReadonlySet<string>): Map<string, Set<string>> {
  const creators = new Map<string, Set<string>>();
  for (const f of sorted(files)) {
    if (!f.path.endsWith(".sql") || isTestPath(f.path) || f.content === undefined || f.content.length > MAX_STRING_CHARS) continue;
    const pkg = unitOf(f.path, roots);
    if (pkg === null) continue;
    for (const line of scanLines(f, true)) {
      for (const m of line.matchAll(CREATE_TABLE)) {
        const t = (m.at(1) ?? "").toLowerCase();
        setFor(creators, t).add(pkg);
      }
    }
  }
  return creators;
}
