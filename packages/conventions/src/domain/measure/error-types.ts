// Entry 28: error-class hierarchy plus the two resilience:* items that give architecture rule 12 an indirect signal
// (plan-conventions-pattern-catalog.md). TS/JS only: another language gives no item. Decisions are "agent-assessed 2026-12-19; owner may
// overrule": error classes are matched by NAME across the repo (a same-named class in two packages is one name); the second resilience
// item (network-only) and the M >= 5 floor on both are mine, the plan lists one id and a vacuity column of "M < 5".
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { classHierarchy } from "../group-structural-idioms.js";
import { isSensitivePath } from "../sensitive-names.js";
import { BUILTIN_ERRORS, DATABASE_LIBRARIES } from "./catalogues/error-types.js";
import type { ClaimTemplate, MeasureContext, MeasureModule } from "./module.js";
import { isTestSupportPath, item } from "./shared.js";

const TS_JS = /\.(tsx?|jsx?|mjs|cjs)$/;
const MIN_IO_FILES = 5;
const GENERATED = /\.d\.[cm]?ts$|\.(gen|generated|min)\.[^/]*$|[._]pb\.[^/]*$|(^|\/)(__generated__|generated)\//;
// A bare `name(` at line start or after a modifier is a method declaration or signature, not a call.
const bare = (name: string): RegExp => new RegExp(String.raw`(?<![.\w$])(?<!^\s*)(?<!\b(?:async|private|public|protected|static|function)\s+)${name}\(`);
const NETWORK = [bare("fetch"), /\baxios\b/, /\bhttps?\.(?:request|get)\(/, bare("got")];
const DB_QUERY = /\.query\(/;
const TIMEOUT = /timeout|AbortSignal|withTimeout|\bsignal:/i;
// Cross-package callers: a proxy for rule 12 (what a caller of a port does), so retry and backoff count alongside timeouts.
const GUARD = /timeout|AbortSignal|withTimeout|\bsignal:|retry|retries|backoff/i;
const errorLike = (base: string): boolean => BUILTIN_ERRORS.has(base) || /(?:Error|Exception)$/.test(base);
const errorsFile = (path: string): boolean => /^(?:errors?|exceptions?)$/i.test((path.slice(path.lastIndexOf("/") + 1).split(".")[0]) ?? "");
const isDbLib = (spec: string): boolean => DATABASE_LIBRARIES.some((l) => spec === l || spec.startsWith(`${l}/`));
// shortcut: a call inside a string literal, or `x.fetch(` on a custom object, is not told apart from a real call; upgrade if a repo shows it.
const hasTimeout = (lines: readonly string[], re: RegExp = TIMEOUT): boolean => lines.some((l) => re.test(l.replace(/\b(?:set|clear)Timeout\b/g, "")));

interface ErrorClass {
  name: string;
  path: string;
  pkg: string | null;
  base: string;
}

function errorClasses(files: readonly RepoFile[], pkgOf: (p: string) => string | null): { classes: ErrorClass[]; names: Set<string> } {
  const all: ErrorClass[] = [];
  for (const f of files)
    for (const u of f.analysis?.units ?? []) {
      if (u.symbol?.kind !== "class") continue;
      const ext = classHierarchy(f.path, u.content).find((h) => h.type === "extends");
      if (ext) all.push({ name: u.symbol.name, path: f.path, pkg: pkgOf(f.path), base: ext.value.slice(ext.value.lastIndexOf(".") + 1) });
    }
  const names = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of all) if (!names.has(c.name) && (errorLike(c.base) || (c.base !== c.name && names.has(c.base)))) grew = !!names.add(c.name);
  }
  return { classes: all.filter((c) => names.has(c.name)), names };
}

function resilienceItems(ctx: MeasureContext, files: readonly RepoFile[]): MeasuredItem[] {
  const { view } = ctx;
  const out: MeasuredItem[] = [];
  const net: RepoFile[] = [];
  const io: RepoFile[] = [];
  // C12: external I/O in package-owned source; a root tool or law script (owned by no package) is not a module calling a port.
  for (const f of files.filter((f) => view.unitOf(f.path) !== null)) {
    const lines = view.linesOf(f);
    const isNet = lines.some((l) => NETWORK.some((re) => re.test(l)));
    if (isNet) net.push(f);
    if (isNet || (lines.some((l) => DB_QUERY.test(l)) && view.specifiersOf(f).some(isDbLib))) io.push(f);
  }
  const timed = (xs: RepoFile[]): RepoFile[] => xs.filter((f) => hasTimeout(view.linesOf(f)));
  if (io.length >= MIN_IO_FILES) out.push(item("resilience:io-files-referencing-timeout", "network or database call files referencing a timeout or abort signal", timed(io).length, io.length, timed(io).map((f) => f.path)));
  if (net.length >= MIN_IO_FILES) out.push(item("resilience:network-files-referencing-timeout", "network call files referencing a timeout or abort signal", timed(net).length, net.length, timed(net).map((f) => f.path)));
  const importing = new Set(ctx.workspaceImports.map((i) => i.fromPath));
  const callers = files.filter((f) => view.unitOf(f.path) !== null && importing.has(f.path));
  const guarded = callers.filter((f) => hasTimeout(view.linesOf(f), GUARD));
  if (callers.length >= MIN_IO_FILES) out.push(item("resilience:cross-package-callers-referencing-timeout", "source files importing another workspace package that reference a timeout, abort signal, retry or backoff", guarded.length, callers.length, guarded.map((f) => f.path)));
  return out;
}

function measure(ctx: MeasureContext): MeasuredItem[] {
  const { view } = ctx;
  const files = view.parsedSources.filter((f) => TS_JS.test(f.path) && !GENERATED.test(f.path) && !isSensitivePath(f.path) && !isTestSupportPath(f.path));
  const out: MeasuredItem[] = [];

  const { classes, names } = errorClasses(files, view.unitOf);
  if (classes.length > 0) {
    const inFile = classes.filter((c) => errorsFile(c.path));
    out.push(item("errors:error-classes-in-errors-files", "error classes declared in an errors or exceptions file", inFile.length, classes.length, inFile.map((c) => c.path)));
    const repoBase = classes.filter((c) => c.base !== c.name && names.has(c.base));
    out.push(item("errors:error-classes-with-repo-base", "error classes extending a base error class declared in this repository", repoBase.length, classes.length, repoBase.map((c) => c.path)));
  }

  const pkgs = new Set(files.flatMap((f) => view.unitOf(f.path) ?? []));
  const declaring = new Set(classes.flatMap((c) => c.pkg ?? []));
  if (pkgs.size > 0) out.push(item("errors:packages-declaring-error-classes", "packages declaring at least one error class", declaring.size, pkgs.size, declaring));

  out.push(...resilienceItems(ctx, files));
  return out;
}

const templates: ClaimTemplate[] = [
  {
    match: "errors:error-classes-in-errors-files",
    kind: "errors-file",
    title: "Error class placement",
    subject: "error classes (classes extending Error or a base whose name ends in Error or Exception)",
    rest: "are declared in an errors or exceptions file",
    exampleKind: "satisfying",
    nonDiscoverable: true,
  },
  {
    match: "errors:error-classes-with-repo-base",
    kind: "errors-base",
    title: "Error class hierarchy",
    subject: "error classes (classes extending Error or a base whose name ends in Error or Exception)",
    rest: "extend a base error class declared in this repository",
    exampleKind: "satisfying",
    nonDiscoverable: true,
  },
  {
    match: "errors:packages-declaring-error-classes",
    kind: "errors-packages",
    title: "Error classes per package",
    subject: "packages with non-test source files",
    rest: "declare at least one error class",
    exampleKind: "satisfying",
    nonDiscoverable: true,
    packageScoped: true,
  },
  {
    match: "resilience:io-files-referencing-timeout",
    kind: "resilience-io-timeout",
    title: "Timeouts on network and database-library calls",
    subject: "non-test source files in packages that call fetch or an HTTP client, or import a database library and call .query",
    rest: "reference a timeout or an abort signal",
    exampleKind: "satisfying",
    nonDiscoverable: true,
  },
  {
    match: "resilience:network-files-referencing-timeout",
    kind: "resilience-network-timeout",
    title: "Timeouts on network calls",
    subject: "non-test source files in packages that make network calls",
    rest: "reference a timeout or an abort signal",
    exampleKind: "satisfying",
    nonDiscoverable: true,
  },
  {
    match: "resilience:cross-package-callers-referencing-timeout",
    kind: "resilience-cross-package",
    title: "Timeouts and retries in files that import another package",
    subject: "non-test source files in packages that import another workspace package",
    rest: "reference a timeout, an abort signal, a retry or a backoff",
    exampleKind: "satisfying",
    nonDiscoverable: true,
  },
];

export const errorTypesModule: MeasureModule = { id: "error-types", family: "errors", languages: ["typescript", "javascript"], status: "experimental", maxItems: 6, templates, measure };
