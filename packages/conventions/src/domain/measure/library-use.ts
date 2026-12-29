// Entries 34, 35, 37, 38 and the DI-container part of 16, `library-use` (plan-conventions-pattern-catalog.md Phase 3): which catalogued
// libraries a repository's packages import (validation, logging, metrics, authn/authz, DI container), how API styles are implemented, where
// schema validation and permission checks sit by directory role, and how console calls and metric names look. Deterministic; fixed
// catalogue vocabulary (`./catalogues/*`) and import specifiers; agent-assessed 2026-12-19; owner may overrule.
//
// Specifiers: JS/TS from file TEXT plus the parser's list (side-effect, `require`, re-export and dynamic forms included, Phase 0 V2); Go and
// Python from the parser's list. A file that failed to parse, was not read, or is over the string cap is excluded from M. Other languages
// give no item. Limits, stated: a dynamic `require(x)` is invisible; a library only declared in a (root) manifest is not counted; metric
// names built dynamically are invisible (undercount) and are read only from JS/TS files that import a catalogued metrics library;
// nested roles (`src/features/x/domain`) are not seen; an MCP/gRPC/Express import cannot tell client from server except for MCP (server subpath only); `@nestjs/common` also marks GraphQL- and gRPC-first apps as `rest`; the DI entry for
// `@nestjs/common` needs `@Injectable(` in the same file. Kill switches: `CONVENTIONS_DISABLED_ITEMS` ids `lib:*`, `validation:*`, `obs:*`,
// `api:*`, `auth:*` (per item or per family).
import { MAX_STRING_CHARS } from "../caps.js";
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { API_DEFINITION_FILES, API_STYLE_LIBRARIES } from "./catalogues/api-style.js";
import { AUTHN_AUTHZ, AUTHN_AUTHZ_LABEL, PERMISSION_CALL } from "./catalogues/authn-authz.js";
import { DI_CONTAINER, DI_CONTAINER_LABEL } from "./catalogues/di-container.js";
import { matchesEntry, type LibraryEntry, type LibraryFamily } from "./catalogues/library-entry.js";
import { LOGGING, LOGGING_LABEL } from "./catalogues/logging.js";
import { METRICS, METRICS_LABEL } from "./catalogues/metrics.js";
import { SCHEMA_VALIDATION } from "./catalogues/schema-validation.js";
import type { ClaimTemplate, MeasureContext, MeasureModule } from "./module.js";
import { byString, discoverable, getOrSet, isTestSupportPath, item, stripComments } from "./shared.js";

const MAX_LIBS_PER_CATEGORY = 8;
const MAX_VALIDATION_ROLES = 8;
const MAX_AUTH_ROLES = 6;
const MAX_ROLE_CHARS = 60;
const MIN_ROLE_FILES = 5;
const MIN_METRIC_NAMES = 5;
const MAX_METRIC_NAME_CHARS = 80;
const MAX_ITEMS = 50;

const CATEGORIES = [
  { id: "schema-validation", entries: SCHEMA_VALIDATION, label: "a schema-validation library", title: "Schema validation libraries" },
  { id: "logging", entries: LOGGING, label: LOGGING_LABEL, title: "Logging libraries" },
  { id: "metrics", entries: METRICS, label: METRICS_LABEL, title: "Metrics libraries" },
  { id: "authn-authz", entries: AUTHN_AUTHZ, label: AUTHN_AUTHZ_LABEL, title: "Authentication and authorization libraries" },
  { id: "di-container", entries: DI_CONTAINER, label: DI_CONTAINER_LABEL, title: "Dependency-injection containers" },
] as const;

// ---- manifest prediction (FLAG-2; agent-assessed 2026-12-19, owner may overrule) ------------------------------------------------------
/** One library as a manifest sees it: the language family of its manifest, a specifier matcher (a declared dependency name is tried as a specifier) and the names to look for in text manifests. */
export interface ManifestProbe {
  readonly family: string;
  readonly matches: (specifier: string) => boolean;
  readonly names: readonly string[];
}
export const probeOfEntry = (e: LibraryEntry): ManifestProbe => ({ family: e.family, matches: (s) => matchesEntry(e, s), names: e.specs });

const MANIFEST_BASENAME: Readonly<Record<string, RegExp>> = { go: /^go\.mod$/, py: /^(pyproject\.toml|requirements[^/]*\.txt)$/ };
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True/false when the package's own manifest(s) were read, null when none could be (never guessed). */
export function manifestDeclares(ctx: MeasureContext, owner: string, probe: ManifestProbe): boolean | null {
  if (probe.family === "js") {
    const pkg = ctx.workspacePackages.find((p) => p.root === owner);
    return pkg ? pkg.dependencies.some((d) => probe.matches(d) || probe.names.some((n) => n.startsWith(`${d}/`))) : null;
  }
  const base = MANIFEST_BASENAME[probe.family];
  if (base === undefined) return null;
  // A Go standard-library path (no dot in its first segment) is never in go.mod: no text can show it.
  const names = probe.names.map((n) => n.replace(/[./\\]+$/, "")).filter((n) => n !== "" && (probe.family !== "go" || n.split("/")[0]?.includes(".")));
  const dir = owner === "." ? "" : `${owner}/`;
  const texts = ctx.view.files.filter((f) => f.path.startsWith(dir) && !f.path.slice(dir.length).includes("/") && base.test(f.path.slice(dir.length)) && f.content !== undefined && f.content.length <= MAX_STRING_CHARS);
  if (texts.length === 0 || names.length === 0) return null;
  return names.some((n) => { const re = new RegExp(`(?<![\\w.-])${escapeRe(n)}(?![\\w-])`, "i"); return texts.some((t) => re.test(t.content ?? "")); });
}

/**
 * True when every package that USES the library (`uses`) declares it in its own manifest: the importers are a subset of the declarers,
 * so the manifests name every candidate and an undeclared import is the only thing they cannot show. A user whose manifest cannot be
 * read for its languages is not predicted (never guessed); a package that does not use the library is not examined.
 * `exact` (a bucket count, e.g. files per directory role) also requires every examined package to declare the library only when it uses it.
 */
export function manifestsPredict(ctx: MeasureContext, owners: ReadonlyMap<string, { uses: boolean; families: ReadonlySet<string> }>, probes: readonly ManifestProbe[], opts: { exact?: boolean } = {}): boolean {
  let users = 0;
  for (const [owner, o] of owners) {
    const results = probes.filter((p) => o.families.has(p.family)).map((p) => manifestDeclares(ctx, owner, p));
    const declared = results.some((r) => r === true);
    if (o.uses) {
      users++;
      if (!declared) return false;
    } else if (opts.exact && (declared || results.every((r) => r === null))) return false;
  }
  return opts.exact ? owners.size > 0 : users > 0;
}

const familyOf = (path: string): LibraryFamily | null => (/\.([mc]?[jt]sx?)$/.test(path) ? "js" : path.endsWith(".go") ? "go" : path.endsWith(".py") ? "py" : null);

interface Row {
  file: RepoFile;
  content: string;
  fam: LibraryFamily;
  pkg: string | null;
  role: string | null;
  specs: readonly string[];
}

const hits = (e: LibraryEntry, r: Row): boolean => e.family === r.fam && r.specs.some((s) => matchesEntry(e, s)) && (e.gate === undefined || r.content.includes(e.gate));
const importsAny = (entries: readonly LibraryEntry[], r: Row): boolean => entries.some((e) => hits(e, r));

const METRIC_CTOR = /\bnew\s+(?:\w+\.)?(?:Counter|Gauge|Histogram|Summary)\s*\(\s*\{[^{}]{0,400}?\bname\s*:\s*(["'])([^"'\n]+)\1/g;
const METRIC_CALL = /\.(?:count|observe|inc|gauge|histogram)\(\s*(["'])([^"'\n]+)\1/g;
const METRIC_NAME = /^[A-Za-z_][\w.:-]*$/;
const UNIT_WORD = /^[a-z0-9]+$/;
const UNIT_SUFFIXES: ReadonlySet<string> = new Set(["total", "seconds", "bytes", "count", "ratio", "info"]);
/** `<word>(_<word>)*_<unit>`: lower-case words, the first starting with a letter, ending in a unit suffix. */
const hasUnitSuffix = (n: string): boolean => {
  const parts = n.split("_");
  return parts.length >= 2 && /^[a-z]/.test(n) && UNIT_SUFFIXES.has(parts.at(-1) ?? "") && parts.every((p) => UNIT_WORD.test(p));
};
const prefixOf = (n: string): string => n.split("_")[0] ?? n;
const CONSOLE_CALL = /\bconsole\.(?:log|warn|error|info|debug)\s*\(/;

/** Roles with at least MIN_ROLE_FILES rows, largest first. */
function bigRoles(rows: readonly Row[]): [string, Row[]][] {
  const by = new Map<string, Row[]>();
  for (const r of rows) if (r.role !== null && r.role !== "." && r.role.length <= MAX_ROLE_CHARS) getOrSet(by, r.role, (): Row[] => []).push(r);
  return [...by].filter(([, rs]) => rs.length >= MIN_ROLE_FILES).sort((a, b) => b[1].length - a[1].length || byString(a[0], b[0]));
}

function measure(ctx: MeasureContext): MeasuredItem[] {
  const { view } = ctx;
  const rows: Row[] = [];
  for (const file of view.parsedSources) {
    const fam = familyOf(file.path);
    if (fam === null || file.content === undefined || file.content.length > MAX_STRING_CHARS || isTestSupportPath(file.path)) continue;
    const parsed = (file.analysis?.imports ?? []).map((i) => i.fromModule);
    rows.push({ file, content: file.content, fam, pkg: view.unitOf(file.path), role: view.roleOf(file.path), specs: fam === "js" ? [...parsed, ...view.specifiersOf(file)] : parsed });
  }
  const packages = new Set(rows.flatMap((r) => (r.pkg === null ? [] : [r.pkg])));
  const pkgRows = rows.filter((r) => r.pkg !== null);
  const families = new Map<string, Set<string>>(); // package -> language families of its rows
  for (const r of pkgRows) getOrSet(families, r.pkg ?? "", () => new Set<string>()).add(r.fam);
  /** Discoverable when the manifests alone predict which packages hit (`uses`): see `manifestsPredict`. */
  const predicted = (i: MeasuredItem, uses: ReadonlySet<string>, entries: readonly LibraryEntry[]): MeasuredItem =>
    manifestsPredict(ctx, new Map([...packages].map((p) => [p, { uses: uses.has(p), families: families.get(p) ?? new Set<string>() }] as const)), entries.map(probeOfEntry)) ? discoverable(i) : i;

  // ---- API style (entry 37): packages implementing a style by catalogue import or a definition file in the package.
  const api: MeasuredItem[] = [];
  for (const [style, libraries] of Object.entries(API_STYLE_LIBRARIES)) {
    const by = new Set(pkgRows.filter((r) => importsAny(libraries, r)).map((r) => r.pkg ?? ""));
    const def = API_DEFINITION_FILES.get(style) ?? null;
    if (def !== null) for (const f of view.files) if (def.test(f.path) && !isTestSupportPath(f.path)) { const p = view.unitOf(f.path); if (p !== null) by.add(p); }
    const n = [...by].filter((p) => packages.has(p));
    if (n.length > 0) api.push(predicted(item(`api:style:${style}`, `packages implementing a ${style} API`, n.length, packages.size, n), new Set(n), libraries));
  }

  // ---- Observability (entry 35): console calls, metric names.
  const obs: MeasuredItem[] = [];
  const jsRows = rows.filter((r) => r.fam === "js");
  if (jsRows.length > 0) {
    const calling = jsRows.filter((r) => view.linesOf(r.file).some((l) => CONSOLE_CALL.test(l)));
    obs.push(item("obs:console-calls-in-source-files", "non-test source files calling console.log, warn, error, info or debug", calling.length, jsRows.length, calling.map((r) => r.file.path)));
  }
  const names = new Map<string, Set<string>>(); // metric name -> packages
  for (const r of jsRows) {
    if (r.pkg === null || !importsAny(METRICS, r)) continue;
    const text = stripComments(r.content);
    for (const re of [METRIC_CTOR, METRIC_CALL]) for (const m of text.matchAll(re)) {
      const name = m.at(2) ?? "";
      if (name.length <= MAX_METRIC_NAME_CHARS && METRIC_NAME.test(name)) getOrSet(names, name, () => new Set<string>()).add(r.pkg);
    }
  }
  if (names.size >= MIN_METRIC_NAMES) {
    const all = [...names.keys()].sort(byString);
    const noUnit = all.filter((n) => !hasUnitSuffix(n));
    obs.push(item("obs:metric-names-with-unit-suffix", "metric names passed to a counter, gauge or histogram call that end in a unit suffix", all.length - noUnit.length, all.length, noUnit));
    const prefixPkgs = new Map<string, Set<string>>();
    for (const n of all) for (const p of names.get(n) ?? []) getOrSet(prefixPkgs, prefixOf(n), () => new Set<string>()).add(p);
    const shared = all.filter((n) => (prefixPkgs.get(prefixOf(n))?.size ?? 0) > 1);
    obs.push(item("obs:metric-names-with-package-prefix", "metric names that start with a prefix only one package uses", all.length - shared.length, all.length, shared));
  }

  // ---- Validation by role (entry 34): per language the catalogue has entries for (a Go file can never match, so it is no part of M), and only for a
  // language in which some file imports a schema-validation library (a library imported only by Python files says nothing about a JavaScript bucket).
  const validation: MeasuredItem[] = [];
  const catalogued = new Set(SCHEMA_VALIDATION.map((e) => e.family));
  const active = new Set(rows.filter((r) => catalogued.has(r.fam) && importsAny(SCHEMA_VALIDATION, r)).map((r) => r.fam));
  for (const [role, rs] of bigRoles(rows.filter((r) => active.has(r.fam))).slice(0, MAX_VALIDATION_ROLES)) {
    const yes = rs.filter((r) => importsAny(SCHEMA_VALIDATION, r));
    const i = item(`validation:schema-import-files-in-role:${role}`, `source files in '${role}' directories that import a schema-validation library`, yes.length, rs.length, yes.map((r) => r.file.path));
    // FLAG-3: the manifests predict the bucket when every owning package declares a schema library exactly when its bucket files import one.
    const owners = new Map<string, { uses: boolean; families: Set<string> }>();
    for (const r of rs) if (r.pkg !== null) { const o = getOrSet(owners, r.pkg, () => ({ uses: false, families: new Set<string>() })); o.uses ||= importsAny(SCHEMA_VALIDATION, r); o.families.add(r.fam); }
    validation.push(rs.every((r) => r.pkg !== null) && manifestsPredict(ctx, owners, SCHEMA_VALIDATION.map(probeOfEntry), { exact: true }) ? discoverable(i) : i);
  }

  // ---- Permission checks by role (entry 38): among files that import an authorization library and call a permission check.
  const auth: MeasuredItem[] = [];
  const authz = AUTHN_AUTHZ.filter((e) => e.authz === true);
  const checking = rows.filter((r) => importsAny(authz, r) && view.linesOf(r.file).some((l) => PERMISSION_CALL.test(l)));
  const checkRoles = new Map<string, Row[]>();
  for (const r of checking) if (r.role !== null && r.role !== "." && r.role.length <= MAX_ROLE_CHARS) getOrSet(checkRoles, r.role, (): Row[] => []).push(r);
  for (const [role, rs] of [...checkRoles].sort((a, b) => b[1].length - a[1].length || byString(a[0], b[0])).slice(0, MAX_AUTH_ROLES)) {
    auth.push(item(`auth:permission-check-files-in-role:${role}`, `files importing an authorization library and calling a permission check that sit in '${role}' directories`, rs.length, checking.length, rs.map((r) => r.file.path)));
  }

  // ---- Library use (entries 34, 35, 38, DI): packages importing each catalogued library.
  const libs: MeasuredItem[] = [];
  for (const cat of CATEGORIES) {
    const found: { name: string; pkgs: Set<string>; entries: LibraryEntry[] }[] = [];
    for (const e of cat.entries) {
      const pkgs = new Set(pkgRows.filter((r) => hits(e, r)).map((r) => r.pkg ?? ""));
      const prior = found.find((f) => f.name === e.name);
      if (prior) {
        for (const p of pkgs) prior.pkgs.add(p);
        prior.entries.push(e);
      } else if (pkgs.size > 0) found.push({ name: e.name, pkgs, entries: [e] });
    }
    for (const f of found.sort((a, b) => b.pkgs.size - a.pkgs.size || byString(a.name, b.name)).slice(0, MAX_LIBS_PER_CATEGORY)) {
      libs.push(predicted(item(`lib:${cat.id}:${f.name}`, `packages importing '${f.name}' (${cat.label})`, f.pkgs.size, packages.size, f.pkgs), f.pkgs, f.entries));
    }
  }

  // Priority order when over the cap: API, observability, validation, auth, then libraries.
  return [...api, ...obs, ...validation, ...auth, ...libs].filter((i) => i.denominator > 0).slice(0, MAX_ITEMS);
}

const libTemplate = (c: (typeof CATEGORIES)[number]): ClaimTemplate => ({
  match: new RegExp(`^lib:${c.id}:(.+)$`),
  kind: `lib-${c.id}`,
  title: c.title,
  subject: "packages with non-test source files",
  rest: (t) => `import '${t}' (${c.label})`,
  exampleKind: "satisfying",
  nonDiscoverable: true,
  packageScoped: true,
});

export const libraryUseModule: MeasureModule = {
  id: "library-use",
  family: "lib",
  languages: ["typescript", "javascript", "go", "python"],
  status: "experimental",
  maxItems: MAX_ITEMS,
  measure,
  templates: [
    ...CATEGORIES.map(libTemplate),
    { match: /^validation:schema-import-files-in-role:(.+)$/, kind: "validation-by-role", title: "Schema validation by directory role", subject: (t) => `source files in '${t}' directories`, rest: "import a schema-validation library", exampleKind: "satisfying", nonDiscoverable: true },
    { match: "obs:console-calls-in-source-files", kind: "obs-console", title: "Console calls", subject: "non-test source files", rest: "call console.log, console.warn, console.error, console.info or console.debug", exampleKind: "satisfying", nonDiscoverable: true },
    { match: "obs:metric-names-with-unit-suffix", kind: "obs-metric-unit", title: "Metric naming", subject: "metric names passed to a counter, gauge or histogram call", rest: "end in a unit suffix (_total, _seconds, _bytes, _count, _ratio or _info)", exampleKind: "exceptions", nonDiscoverable: true },
    { match: "obs:metric-names-with-package-prefix", kind: "obs-metric-prefix", title: "Metric name prefixes", subject: "metric names passed to a counter, gauge or histogram call", rest: "start with a prefix that only one package uses", exampleKind: "exceptions", nonDiscoverable: true, packageScoped: true },
    { match: /^api:style:(rest|graphql|grpc|mcp|trpc|openapi)$/, kind: "api-style", title: "API style", subject: "packages with non-test source files", rest: (t) => `implement a ${t} API (by a library import or a definition file)`, exampleKind: "satisfying", nonDiscoverable: true, packageScoped: true },
    { match: /^auth:permission-check-files-in-role:(.+)$/, kind: "auth-permission-role", title: "Permission checks by directory role", subject: "files that import an authorization library and call a permission check", rest: (t) => `are located in '${t}' directories`, exampleKind: "satisfying", nonDiscoverable: true },
  ],
};
