// Measured, generic convention evidence (plan "Phase 1 re-gate" extractors). Each extractor returns
// `MeasuredItem`s ("N of M units") so a claim's scope is mechanically checkable (`checkClaimScope`).
// Generic by construction: they know directory roles, file-name stems, SQL and `new X(` / env-read syntax,
// never this repo's vocabulary. Pure, order-independent (input sorted, output sorted by id), size-capped:
// a string over MAX_STRING_CHARS is never scanned and a line over MAX_LINE_CHARS is skipped.
import type { SymbolKind } from "@knowhow/code-analysis";

import { MAX_LINE_CHARS, MAX_STRING_CHARS } from "./caps.js";
import type { MeasuredItem, RepoFile } from "./dtos.js";
import { classHierarchy } from "./group-structural-idioms.js";
import { isTestPath, layerOf } from "./layering.js";
import { resolveSpecifier, specifierContext, unitOf, type SpecifierContext, type WorkspacePackage } from "./workspace-packages.js";

const MAX_EXAMPLES = 5;
const MAX_TABLES = 500;
/** A directory role is only reported as a convention when at least this many directories have it. */
export const MIN_ROLE_UNITS = 3;

const SOURCE_EXT = /\.(tsx?|jsx?|mjs|cjs|go|php|py|java|kt)$/;
const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const stem = (path: string): string => (path.split("/").pop() ?? path).replace(/\.[^.]+$/, "");
const sorted = <T extends { path: string }>(files: readonly T[]): T[] => [...files].sort((a, b) => byString(a.path, b.path));
const examples = (xs: Iterable<string>): string[] => [...new Set(xs)].sort(byString).slice(0, MAX_EXAMPLES);
const item = (id: string, label: string, numerator: number, denominator: number, ex: Iterable<string> = []): MeasuredItem => ({
  id,
  label,
  numerator,
  denominator,
  examples: examples(ex),
});

const isSource = (f: RepoFile): boolean => SOURCE_EXT.test(f.path) && !isTestPath(f.path);

/** Content lines safe to scan: the file is size-capped, over-long lines and comment lines are skipped. */
function* scanLines(file: RepoFile, allowSql = false): Generator<string> {
  const content = file.content;
  if (content === undefined || content.length > MAX_STRING_CHARS) return;
  if (!allowSql && !SOURCE_EXT.test(file.path)) return;
  for (const line of content.split("\n")) {
    if (line.length > MAX_LINE_CHARS || /^\s*(\/\/|\*|\/\*|#|--)/.test(line)) continue;
    yield line;
  }
}

// ---- (b) data ownership ----------------------------------------------------------------------------------

const CREATE_TABLE = /\bCREATE\s+(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?[\w]+"?\.)?"?([A-Za-z_]\w*)"?/gi;

/** Comments are removed so a prose word in one ("cursor into page") is never read as SQL. Block comments first, then whole-line `//`, `*`, `--`, `#`. */
const stripComments = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => l.length <= MAX_LINE_CHARS && !/^\s*(\/\/|\*|#|--)/.test(l))
    .join("\n");

/** `.sql` files are SQL throughout; in source files only the text of string/template literals can be SQL. */
const LITERAL = /`(?:[^`\\]|\\[\s\S])*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;
function sqlTexts(file: RepoFile): string[] {
  const content = file.content;
  if (content === undefined || content.length > MAX_STRING_CHARS) return [];
  const text = stripComments(content);
  return file.path.endsWith(".sql") ? [text] : text.match(LITERAL) ?? [];
}

/**
 * For SQL migrations: which package creates which table, and which other packages mention it in SQL STATEMENTS: text
 * inside a string/template literal (or a `.sql` file), comments removed, in a statement shape (`select .. from T`,
 * `join T on|using`, `insert into T`, `update T set`, `delete from T`, `create|alter|drop|truncate table T`,
 * `references T(`). A bare table name after `from`/`into` in prose is not a reference. Name-based, so two schemas with one
 * table name are one table; ORM calls and SQL built by concatenation are invisible.
 */
export function measureDataOwnership(files: readonly RepoFile[], roots: ReadonlySet<string>): MeasuredItem[] {
  const creators = new Map<string, Set<string>>();
  for (const f of sorted(files)) {
    if (!f.path.endsWith(".sql") || isTestPath(f.path) || f.content === undefined || f.content.length > MAX_STRING_CHARS) continue;
    const pkg = unitOf(f.path, roots);
    if (pkg === null) continue;
    for (const line of scanLines(f, true)) {
      for (const m of line.matchAll(CREATE_TABLE)) {
        const t = m[1]!.toLowerCase();
        (creators.get(t) ?? creators.set(t, new Set()).get(t)!).add(pkg);
      }
    }
  }
  const tables = [...creators.keys()].sort(byString).slice(0, MAX_TABLES);
  if (tables.length === 0) return [];
  const names = tables.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const target = `(?:if\\s+(?:not\\s+)?exists\\s+)?(?:"?\\w+"?\\.)?"?(${names})"?\\b`;
  const writeRe = new RegExp(`\\binsert\\s+into\\s+${target}|\\bupdate\\s+${target}\\s+(?:as\\s+\\w+\\s+)?set\\b|\\bdelete\\s+from\\s+${target}`, "gi");
  const re = new RegExp(
    `\\b(?:select|delete)\\b[^;]{0,2000}?\\bfrom\\s+${target}|\\bjoin\\s+${target}(?:\\s+(?:as\\s+)?\\w+)?\\s+(?:on|using)\\b|\\b(?:create|alter|drop|truncate)\\s+table\\s+${target}|\\breferences\\s+${target}\\s*\\(|${writeRe.source}`,
    "gi",
  );
  const referencedBy = new Map<string, Set<string>>();
  const writtenBy = new Map<string, Set<string>>();
  const note = (map: Map<string, Set<string>>, t: string, pkg: string): void => void (map.get(t) ?? map.set(t, new Set()).get(t)!).add(pkg);
  for (const f of sorted(files)) {
    if (isTestPath(f.path) || (!SOURCE_EXT.test(f.path) && !f.path.endsWith(".sql"))) continue;
    const pkg = unitOf(f.path, roots);
    if (pkg === null) continue;
    for (const text of sqlTexts(f)) {
      // Each alternative of the pattern has its own capture group; exactly one is set per match.
      const tableOf = (m: RegExpMatchArray): string => m.slice(1).find((g) => g !== undefined)!.toLowerCase();
      for (const m of text.matchAll(re)) {
        const t = tableOf(m);
        if (!creators.get(t)?.has(pkg)) note(referencedBy, t, pkg); // the creating package's own use is ownership, not leakage
      }
      for (const m of text.matchAll(writeRe)) {
        const t = tableOf(m);
        if (!creators.get(t)?.has(pkg)) note(writtenBy, t, pkg);
      }
    }
  }
  return [
    item(
      "data:tables-written-only-by-creating-package",
      "SQL tables that no package other than their creator writes (INSERT INTO, UPDATE, DELETE FROM in SQL text)",
      tables.length - writtenBy.size,
      tables.length,
      [...writtenBy].map(([t, by]) => `${t} <- ${[...by].sort(byString).join(",")}`),
    ),
    item(
      "data:tables-referenced-by-other-packages",
      "SQL tables referenced in SQL text by at least one package other than their creator",
      referencedBy.size,
      tables.length,
      [...referencedBy].map(([t, by]) => `${t} <- ${[...by].sort(byString).join(",")}`),
    ),
  ];
}

// ---- (c) config namespacing ------------------------------------------------------------------------------

const ENV_READS = [
  /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bprocess\.env\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
  /\bos\.Getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g,
  /(?<![.\w])getenv\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\bos\.environ(?:\.get)?\s*[[(]\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\bSystem\.getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g,
];
/** Reads whose variable name is not a literal: the extractor cannot see which variable is read. */
const ENV_DYNAMIC_READS = [
  /\bprocess\.env\[\s*(?!["'][A-Za-z_][A-Za-z0-9_]*["']\s*\])/g,
  /\bprocess\.env\b(?!\s*[.[])/g, // whole-object use: spread, multi-line destructuring, passed on
  /\bos\.Getenv\(\s*(?!"[A-Za-z_][A-Za-z0-9_]*")/g,
  /(?<![.\w])getenv\(\s*(?!["'][A-Za-z_][A-Za-z0-9_]*["'])/g,
  /\bos\.environ(?:\.get)?\s*[[(]\s*(?!["'][A-Za-z_][A-Za-z0-9_]*["'])/g,
  /\bSystem\.getenv\(\s*(?!"[A-Za-z_][A-Za-z0-9_]*")/g,
];
/** `const { A, B: b } = process.env` on one line: literal reads of A and B. */
const ENV_DESTRUCTURE = /\{([^{}]*)\}\s*=\s*process\.env\b(?!\s*[.[])/g;

/**
 * Environment-variable reads per package: how many names are read by one package only, and how many share a
 * `PREFIX_` that only one package uses; plus how many reads are dynamic (name not a literal), which none of the
 * other numbers can see. False positives: only literal reads count toward the first two items.
 */
export function measureConfigNamespacing(files: readonly RepoFile[], roots: ReadonlySet<string>): MeasuredItem[] {
  const readers = new Map<string, Set<string>>();
  let literalSites = 0;
  const dynamic: string[] = [];
  const add = (name: string, pkg: string): void => {
    (readers.get(name) ?? readers.set(name, new Set()).get(name)!).add(pkg);
    literalSites++;
  };
  for (const f of sorted(files)) {
    if (!isSource(f)) continue;
    const pkg = unitOf(f.path, roots);
    if (pkg === null) continue;
    for (let line of scanLines(f)) {
      for (const m of line.matchAll(ENV_DESTRUCTURE)) {
        for (const part of m[1]!.split(",")) {
          const name = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::|=|$)/.exec(part)?.[1];
          if (name) add(name, pkg);
        }
      }
      line = line.replace(ENV_DESTRUCTURE, "");
      for (const re of ENV_READS) for (const m of line.matchAll(re)) add(m[1]!, pkg);
      for (const re of ENV_DYNAMIC_READS) for (const _m of line.matchAll(re)) dynamic.push(f.path);
    }
  }
  const out: MeasuredItem[] = [];
  if (literalSites + dynamic.length === 0) return out;
  out.push(item("env:unresolved-dynamic-reads", "environment reads whose variable name is not a literal (invisible to the other env:* items, which undercount by this many)", dynamic.length, literalSites + dynamic.length, dynamic));
  const vars = [...readers.keys()].sort(byString);
  if (vars.length === 0) return out;
  const prefixOf = (v: string): string => (v.includes("_") ? v.slice(0, v.indexOf("_")) : "");
  const prefixReaders = new Map<string, Set<string>>();
  for (const v of vars) {
    const p = prefixOf(v);
    if (p === "") continue;
    const set = prefixReaders.get(p) ?? prefixReaders.set(p, new Set()).get(p)!;
    for (const pkg of readers.get(v)!) set.add(pkg);
  }
  const exclusive = vars.filter((v) => prefixOf(v) !== "" && prefixReaders.get(prefixOf(v))!.size === 1);
  const shared = vars.filter((v) => readers.get(v)!.size > 1);
  out.push(
    item("env:vars-read-by-one-package", "environment variable names read by exactly one package", vars.length - shared.length, vars.length, shared.map((v) => `${v} (${readers.get(v)!.size} packages)`)),
    item("env:vars-with-package-exclusive-prefix", "environment variable names whose leading PREFIX_ segment is read by one package only", exclusive.length, vars.length, vars.filter((v) => !exclusive.includes(v))),
  );
  return out.sort((x, y) => byString(x.id, y.id));
}

// ---- (d) interface placement, (e) composition root -------------------------------------------------------

interface InterfaceDecl {
  name: string;
  path: string;
  pkg: string;
  role: string;
}
interface ClassDecl {
  name: string;
  path: string;
  pkg: string;
  role: string;
  implementsNames: string[];
  /** Package-qualified keys of the repo-declared interfaces this class implements (`pkg\0name`). */
  implementsKeys: string[];
}

const key = (pkg: string, name: string): string => `${pkg}\0${name}`;

/**
 * Which package declares `name` as seen from `file`: the file's own package, else the package its import of `name`
 * points at, else the only package declaring it. Null when the name is external, imported from a package that does
 * not declare it, or ambiguous (two packages declare it and nothing says which) - unresolved names are never
 * guessed, so same-named symbols in different packages do not collide.
 */
function declaringPackage(file: RepoFile, pkg: string, name: string, declaring: ReadonlyMap<string, ReadonlySet<string>>, ctx: SpecifierContext): string | null {
  const pkgs = declaring.get(name);
  if (!pkgs) return null;
  if (pkgs.has(pkg)) return pkg;
  const imp = file.analysis?.imports.find((i) => i.importedName === name);
  if (imp) {
    const r = resolveSpecifier(file.path, imp.fromModule, ctx);
    return r && pkgs.has(r.toUnit) ? r.toUnit : null;
  }
  return pkgs.size === 1 ? [...pkgs][0]! : null;
}

function declarations(files: readonly RepoFile[], roots: ReadonlySet<string>, packages: readonly WorkspacePackage[]): { interfaces: InterfaceDecl[]; classes: ClassDecl[]; ctx: SpecifierContext; ifaceDeclaring: Map<string, Set<string>> } {
  const interfaces: InterfaceDecl[] = [];
  const raw: Omit<ClassDecl, "implementsKeys">[] = [];
  const ctx = specifierContext(files, roots, packages);
  for (const f of sorted(files)) {
    const pkg = unitOf(f.path, roots);
    if (pkg === null || !f.analysis || !isSource(f)) continue;
    const role = layerOf(f.path, pkg);
    for (const u of f.analysis.units) {
      const kind: SymbolKind | undefined = u.symbol?.kind;
      if (kind === "interface") interfaces.push({ name: u.symbol!.name, path: f.path, pkg, role });
      else if (kind === "class") {
        const implementsNames = classHierarchy(f.path, u.content).filter((h) => h.type === "implements").map((h) => h.value);
        raw.push({ name: u.symbol!.name, path: f.path, pkg, role, implementsNames });
      }
    }
  }
  const ifaceDeclaring = new Map<string, Set<string>>();
  for (const i of interfaces) (ifaceDeclaring.get(i.name) ?? ifaceDeclaring.set(i.name, new Set()).get(i.name)!).add(i.pkg);
  const byPath = new Map(files.map((f) => [f.path, f] as const));
  const classes = raw.map((c) => ({
    ...c,
    implementsKeys: c.implementsNames.flatMap((n) => {
      const owner = declaringPackage(byPath.get(c.path)!, c.pkg, n, ifaceDeclaring, ctx);
      return owner === null ? [] : [key(owner, n)];
    }),
  }));
  return { interfaces, classes, ctx, ifaceDeclaring };
}

/**
 * Where interfaces are declared and which classes implement them, by directory role. Matching is package-qualified:
 * a class implements the interface declared in its own package, or in the package it imports the name from, so two
 * interfaces with one name in different packages stay two. Names that cannot be attributed are left out.
 * Implementer shares are over classes implementing a repo-declared interface.
 */
export function measureInterfacePlacement(files: readonly RepoFile[], roots: ReadonlySet<string>, packages: readonly WorkspacePackage[] = []): MeasuredItem[] {
  const { interfaces, classes } = declarations(files, roots, packages);
  if (interfaces.length === 0) return [];
  const out: MeasuredItem[] = [];
  const roleCount = (xs: { role: string }[]): Map<string, number> => xs.reduce((m, x) => m.set(x.role, (m.get(x.role) ?? 0) + 1), new Map<string, number>());
  for (const [role, n] of roleCount(interfaces)) {
    out.push(item(`interface:declared-in-role:${role}`, `interface declarations located in a '${role}' directory`, n, interfaces.length, interfaces.filter((i) => i.role === role).map((i) => `${i.path}#${i.name}`)));
  }
  const declaredRoles = new Map<string, Set<string>>();
  for (const i of interfaces) (declaredRoles.get(key(i.pkg, i.name)) ?? declaredRoles.set(key(i.pkg, i.name), new Set()).get(key(i.pkg, i.name))!).add(i.role);
  const implementers = classes.filter((c) => c.implementsKeys.length > 0);
  for (const [role, n] of roleCount(implementers)) {
    out.push(item(`interface:implemented-in-role:${role}`, `classes implementing a repo-declared interface that are located in a '${role}' directory`, n, implementers.length, implementers.filter((c) => c.role === role).map((c) => `${c.path}#${c.name}`)));
  }
  const implemented = [...declaredRoles.keys()].filter((k) => implementers.some((c) => c.implementsKeys.includes(k)));
  const crossRole = implemented.filter((k) => implementers.filter((c) => c.implementsKeys.includes(k)).every((c) => !declaredRoles.get(k)!.has(c.role)));
  out.push(item("interface:implemented-only-outside-declaring-role", "implemented interfaces whose implementations all sit in a different directory role than the declaration", crossRole.length, implemented.length, crossRole.map((k) => k.replace("\0", "#"))));
  return out.sort((a, b) => byString(a.id, b.id));
}

const NEW_EXPR = /\bnew\s+([A-Z][A-Za-z0-9_]*)\s*\(/g;

/**
 * Where classes that implement a repo-declared interface are instantiated (`new X(`): outside their own
 * package, concentrated in one package (the composition root, if any), and by the instantiating file's
 * directory role. `X` is attributed to a package like an interface name (own package, imported-from, only
 * declarer); an ambiguous `X` is not counted. False positives: DI-container registrations without `new` are
 * invisible.
 */
export function measureCompositionRoot(files: readonly RepoFile[], roots: ReadonlySet<string>, packages: readonly WorkspacePackage[] = []): MeasuredItem[] {
  const { classes, ctx } = declarations(files, roots, packages);
  // Resolve `new X` against every declared class first (a same-named non-implementer in the file's own package wins),
  // then keep only the sites whose resolved class implements a repo-declared interface.
  const classPkgs = new Map<string, Set<string>>();
  const implementers = new Set<string>();
  for (const c of classes) {
    (classPkgs.get(c.name) ?? classPkgs.set(c.name, new Set()).get(c.name)!).add(c.pkg);
    if (c.implementsKeys.length > 0) implementers.add(key(c.pkg, c.name));
  }
  if (implementers.size === 0) return [];
  const sites: { path: string; pkg: string; role: string; cls: string; cross: boolean }[] = [];
  for (const f of sorted(files)) {
    if (!isSource(f)) continue;
    const pkg = unitOf(f.path, roots);
    if (pkg === null) continue;
    for (const line of scanLines(f)) {
      for (const m of line.matchAll(NEW_EXPR)) {
        const owner = declaringPackage(f, pkg, m[1]!, classPkgs, ctx);
        if (owner !== null && implementers.has(key(owner, m[1]!))) sites.push({ path: f.path, pkg, role: layerOf(f.path, pkg), cls: m[1]!, cross: owner !== pkg });
      }
    }
  }
  if (sites.length === 0) return [];
  const out: MeasuredItem[] = [];
  const cross = sites.filter((s) => s.cross);
  out.push(item("compose:instantiations-outside-own-package", "instantiations of interface-implementing classes made from a package other than the class's own", cross.length, sites.length, cross.map((s) => `${s.path} new ${s.cls}`)));
  if (cross.length > 0) {
    const perPkg = cross.reduce((m, s) => m.set(s.pkg, (m.get(s.pkg) ?? 0) + 1), new Map<string, number>());
    const [top, n] = [...perPkg].sort((a, b) => b[1] - a[1] || byString(a[0], b[0]))[0]!;
    out.push(item("compose:cross-package-instantiations-in-top-package", "cross-package instantiations made from the single package that makes the most of them", n, cross.length, [top]));
  }
  const roles = sites.reduce((m, s) => m.set(s.role, (m.get(s.role) ?? 0) + 1), new Map<string, number>());
  for (const [role, n] of roles) out.push(item(`compose:instantiation-sites-in-role:${role}`, `instantiations of interface-implementing classes made from a '${role}' directory`, n, sites.length, sites.filter((s) => s.role === role).map((s) => `${s.path} new ${s.cls}`)));
  return out.sort((a, b) => byString(a.id, b.id));
}

// ---- (f) per-directory-role and per-package file conventions ---------------------------------------------

const ERRORS_STEM = /^(errors?|exceptions?)(\.|$)/i;

/**
 * Shares for generic file conventions: per directory role (reported only when at least MIN_ROLE_UNITS package
 * directories have that role) whether the role directory holds an errors file / a barrel (`index.*`); per package
 * whether it has a README, a barrel, an errors file, any test, a colocated test. Units are (package, role)
 * directories or packages with at least one non-test source file.
 */
export function measureFileConventions(files: readonly RepoFile[], roots: ReadonlySet<string>): MeasuredItem[] {
  const all = sorted(files);
  const sources = all.filter((f) => isSource(f));
  const sourceStems = new Set(sources.map((f) => f.path.replace(/\.[^.]+$/, "")));
  type Has = { readme: boolean; barrel: boolean; errors: boolean; tests: boolean; colocated: boolean };
  const packages = new Map<string, Has>();
  const roleDirs = new Map<string, Map<string, { errors: boolean; barrel: boolean }>>();
  const dirOf = (p: string): string => p.split("/").slice(0, -1).join("/");
  for (const f of sources) {
    const pkg = unitOf(f.path, roots);
    if (pkg === null) continue;
    const prefix = pkg === "." ? "" : `${pkg}/`;
    const has = packages.get(pkg) ?? packages.set(pkg, { readme: false, barrel: false, errors: false, tests: false, colocated: false }).get(pkg)!;
    const dir = dirOf(f.path);
    const base = stem(f.path);
    const isErrors = ERRORS_STEM.test(base);
    if (isErrors) has.errors = true;
    if (base === "index" && [prefix, `${prefix}src/`, `${prefix}lib/`].some((d) => `${dir}/` === d || (dir === "" && d === ""))) has.barrel = true;
    const role = layerOf(f.path, pkg);
    if (role === ".") continue;
    const rest = f.path.slice(prefix.length);
    const roleDir = `${prefix}${/^(src|lib)\//.test(rest) ? `${rest.split("/")[0]}/` : ""}${role}`;
    const perRole = roleDirs.get(role) ?? roleDirs.set(role, new Map()).get(role)!;
    const flags = perRole.get(`${pkg}\0${role}`) ?? perRole.set(`${pkg}\0${role}`, { errors: false, barrel: false }).get(`${pkg}\0${role}`)!;
    if (isErrors) flags.errors = true;
    if (base === "index" && dir === roleDir) flags.barrel = true;
  }
  for (const f of all) {
    const pkg = unitOf(f.path, roots);
    const has = pkg === null ? undefined : packages.get(pkg);
    if (!has) continue;
    if (/(^|\/)README(\.[a-z]+)?$/i.test(f.path)) {
      if (dirOf(f.path) === (pkg === "." ? "" : pkg)) has.readme = true;
    } else if (SOURCE_EXT.test(f.path) && isTestPath(f.path)) {
      has.tests = true;
      if (sourceStems.has(f.path.replace(/\.(test|spec)\.[^.]+$/, ""))) has.colocated = true;
    }
  }
  const out: MeasuredItem[] = [];
  const pkgNames = [...packages.keys()].sort(byString);
  const pkgItem = (id: string, label: string, pick: (h: Has) => boolean): void => {
    const missing = pkgNames.filter((n) => !pick(packages.get(n)!));
    out.push(item(id, label, pkgNames.length - missing.length, pkgNames.length, missing));
  };
  if (pkgNames.length > 0) {
    pkgItem("package:has-readme", "packages (with source files) that have a README at their root", (h) => h.readme);
    pkgItem("package:has-barrel", "packages (with source files) that have an index file at their root, src or lib", (h) => h.barrel);
    pkgItem("package:has-errors-file", "packages (with source files) that have an errors/exceptions file", (h) => h.errors);
    pkgItem("package:has-tests", "packages (with source files) that have any test file", (h) => h.tests);
    pkgItem("package:has-colocated-test", "packages (with source files) with a test file beside a source file of the same stem", (h) => h.colocated);
  }
  for (const [role, dirs] of [...roleDirs].sort((a, b) => byString(a[0], b[0]))) {
    if (dirs.size < MIN_ROLE_UNITS) continue;
    const entries = [...dirs].sort((a, b) => byString(a[0], b[0]));
    for (const key of ["errors", "barrel"] as const) {
      const lacking = entries.filter(([, v]) => !v[key]).map(([k]) => k.replace("\0", "/"));
      out.push(item(`role:${role}:has-${key}-file`, `'${role}' directories (one per package) that hold ${key === "errors" ? "an errors/exceptions file" : "an index file"}`, entries.length - lacking.length, entries.length, lacking));
    }
  }
  return out.sort((a, b) => byString(a.id, b.id));
}

// ---- test-framework conventions (reported separately from layering and idioms) -----------------------------

/**
 * Facts about the test files themselves: file-name pattern, colocation, and the most-imported external
 * modules (the test framework shows up here). Tests are excluded from every other extractor.
 */
export function measureTestConventions(files: readonly RepoFile[]): MeasuredItem[] {
  const tests = sorted(files).filter((f) => SOURCE_EXT.test(f.path) && isTestPath(f.path));
  if (tests.length === 0) return [];
  const sourceStems = new Set(files.filter(isSource).map((f) => f.path.replace(/\.[^.]+$/, "")));
  const out: MeasuredItem[] = [];
  const suffix = (p: string): string => (/\.test\.[^.]+$/.test(p) ? ".test" : /\.spec\.[^.]+$/.test(p) ? ".spec" : /(^|\/)__tests__\//.test(p) ? "__tests__-dir" : "other");
  const kinds = tests.reduce((m, f) => m.set(suffix(f.path), (m.get(suffix(f.path)) ?? 0) + 1), new Map<string, number>());
  for (const [k, n] of kinds) out.push(item(`test:file-pattern:${k}`, `test files named with the '${k}' pattern`, n, tests.length, tests.filter((f) => suffix(f.path) === k).map((f) => f.path)));
  const colocated = tests.filter((f) => sourceStems.has(f.path.replace(/\.(test|spec)\.[^.]+$/, "")));
  out.push(item("test:colocated-with-source", "test files beside a source file of the same stem", colocated.length, tests.length, tests.filter((f) => !colocated.includes(f)).map((f) => f.path)));
  const importers = new Map<string, Set<string>>();
  for (const f of tests) {
    for (const imp of f.analysis?.imports ?? []) {
      const s = imp.fromModule;
      if (s.startsWith(".") || s.startsWith("node:")) continue;
      const mod = s.startsWith("@") ? s.split("/").slice(0, 2).join("/") : s.split("/")[0]!;
      (importers.get(mod) ?? importers.set(mod, new Set()).get(mod)!).add(f.path);
    }
  }
  const top = [...importers].sort((a, b) => b[1].size - a[1].size || byString(a[0], b[0])).slice(0, 3);
  for (const [mod, set] of top) out.push(item(`test:imports-module:${mod}`, `test files that import '${mod}'`, set.size, tests.length, tests.filter((f) => !set.has(f.path)).map((f) => f.path)));
  return out.sort((a, b) => byString(a.id, b.id));
}
