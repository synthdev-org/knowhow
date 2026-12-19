// Entry 31: file and symbol naming shares per role (plan-conventions-pattern-catalog.md). Names only, TS/JS only (another language gives
// no item). Decisions below are "agent-assessed 2026-12-19; owner may overrule".
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { isSensitivePath } from "../sensitive-names.js";
import type { ClaimTemplate, MeasureContext, MeasureModule } from "./module.js";
import { byString, isTestSupportPath, item } from "./shared.js";

const MAX_ROLES = 8;
const MIN_ROLE_FILES = 5;
const MIN_ROLE_CLASSES = 5;
const MIN_SUFFIX_CLASSES = 3;
const TS_JS = /\.(tsx?|jsx?|mjs|cjs)$/;
// shortcut: generated-file detection is by name/directory only; upgrade to a header-comment probe if a repo's generator uses neither.
const GENERATED = /\.d\.[cm]?ts$|\.(gen|generated|min)\.[^/]*$|[._]pb\.[^/]*$|(^|\/)(__generated__|generated)\//;

export type NameCase = "kebab" | "camel" | "pascal" | "snake" | "lower";

/** The file stem: the basename before its first `.`. */
export const stemOf = (path: string): string => {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.indexOf(".");
  return dot < 0 ? base : base.slice(0, dot);
};

/** The case of one stem, or null (UPPER, mixed separators, `[id]`, `_app`, empty): such a stem lowers the share, it never matches. */
export function caseOf(stem: string): NameCase | null {
  if (/^[a-z0-9]+$/.test(stem)) return "lower";
  if (/^[a-z0-9]+(-[a-z0-9]+)+$/.test(stem)) return "kebab";
  if (/^[a-z0-9]+(_[a-z0-9]+)+$/.test(stem)) return "snake";
  if (/^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(stem)) return "camel";
  if (/^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/.test(stem)) return "pascal";
  return null;
}

/** The last PascalCase word of a class name (`HTTPServer` -> `Server`, `FooAPI` -> `API`), or null for a name with no capital word. */
export const suffixOf = (name: string): string | null => /[A-Z]+(?![a-z])$|[A-Z][a-z0-9]*$/.exec(name)?.[0] ?? null;

const normalize = (s: string): string => s.toLowerCase().replace(/[-_.\s]/g, "");

/** The modal key of a tally: highest count, ties broken lexicographically (deterministic whatever the input order). */
function modal(counts: ReadonlyMap<string, number>): [string, number] | undefined {
  let best: [string, number] | undefined;
  for (const [k, n] of [...counts].sort((a, b) => byString(a[0], b[0]))) if (!best || n > best[1]) best = [k, n];
  return best;
}

const eligible = (f: RepoFile): boolean => TS_JS.test(f.path) && !GENERATED.test(f.path) && !isSensitivePath(f.path) && !isTestSupportPath(f.path) && !(f.path.slice(f.path.lastIndexOf("/") + 1)).startsWith(".");

/** Roles by descending member count (ties by name), at most MAX_ROLES, each with at least `min` members. */
function topRoles<T>(byRole: ReadonlyMap<string, T[]>, min: number): [string, T[]][] {
  return [...byRole].filter(([, v]) => v.length >= min).sort((a, b) => b[1].length - a[1].length || byString(a[0], b[0])).slice(0, MAX_ROLES);
}

function group<T>(xs: readonly T[], roleOf: (x: T) => string | null): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const x of xs) {
    const r = roleOf(x);
    if (r !== null) (out.get(r) ?? out.set(r, []).get(r)!).push(x);
  }
  return out;
}

function measure(ctx: MeasureContext): MeasuredItem[] {
  const { view } = ctx;
  const out: MeasuredItem[] = [];

  // naming:file-case:<role>:<case>
  const files = view.sources.filter(eligible);
  for (const [role, members] of topRoles(group(files, (f) => view.roleOf(f.path)), MIN_ROLE_FILES)) {
    const tally = new Map<string, number>();
    for (const f of members) {
      const c = caseOf(stemOf(f.path));
      if (c) tally.set(c, (tally.get(c) ?? 0) + 1);
    }
    const top = modal(tally);
    if (!top) continue;
    out.push(item(`naming:file-case:${role}:${top[0]}`, `source files in '${role}' directories with ${top[0]}-case names`, top[1], members.length, members.filter((f) => caseOf(stemOf(f.path)) !== top[0]).map((f) => f.path)));
  }

  // naming:class-suffix:<role>:<Suffix> and the global stem-matches-symbol item
  const classes: { name: string; path: string; role: string }[] = [];
  let single = 0;
  const matching: string[] = [];
  const mismatching: string[] = [];
  for (const f of view.parsedSources.filter(eligible)) {
    const decls = (f.analysis?.units ?? []).flatMap((u) => (u.symbol && (u.symbol.kind === "class" || u.symbol.kind === "interface") ? [{ name: u.symbol.name, kind: u.symbol.kind }] : []));
    const role = view.roleOf(f.path);
    if (role !== null) for (const d of decls) if (d.kind === "class") classes.push({ name: d.name, path: f.path, role });
    if (decls.length !== 1) continue;
    single++;
    const base = f.path.slice(f.path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, ""); // dots are separators too: `user.service.ts` matches `UserService`
    (normalize(base) === normalize(decls[0]!.name) ? matching : mismatching).push(f.path);
  }
  for (const [role, members] of topRoles(group(classes, (c) => c.role), MIN_ROLE_CLASSES)) {
    const tally = new Map<string, number>();
    for (const c of members) {
      const s = suffixOf(c.name);
      if (s) tally.set(s, (tally.get(s) ?? 0) + 1);
    }
    const top = modal(tally);
    if (!top || top[1] < MIN_SUFFIX_CLASSES) continue;
    out.push(item(`naming:class-suffix:${role}:${top[0]}`, `classes in '${role}' directories with names ending in '${top[0]}'`, top[1], members.length, members.filter((c) => suffixOf(c.name) === top[0]).map((c) => c.path)));
  }
  if (single > 0) out.push(item("naming:file-stem-matches-symbol", "source files declaring exactly one class or interface whose file name matches the declared name", matching.length, single, matching));
  return out;
}

const lastColon = (tail: string): [string, string] => {
  const i = tail.lastIndexOf(":");
  return [tail.slice(0, i), tail.slice(i + 1)];
};
const roleText = (role: string): string => (role === "." ? "package-root directories" : `'${role}' directories`);

const templates: ClaimTemplate[] = [
  {
    match: /^naming:file-case:(.+)$/,
    kind: "naming-file-case",
    title: "File naming",
    subject: (t) => `source files in ${roleText(lastColon(t)[0])}`,
    rest: (t) => `have ${lastColon(t)[1]}-case names`,
    exampleKind: "exceptions",
    nonDiscoverable: false,
  },
  {
    match: /^naming:class-suffix:(.+)$/,
    kind: "naming-class-suffix",
    title: "Class naming",
    subject: (t) => `classes in ${roleText(lastColon(t)[0])}`,
    rest: (t) => `have names ending in '${lastColon(t)[1]}'`,
    exampleKind: "satisfying",
    nonDiscoverable: true,
  },
  {
    match: "naming:file-stem-matches-symbol",
    kind: "naming-file-symbol",
    title: "File and symbol naming",
    subject: "source files declaring exactly one class or interface",
    rest: "have a file name that matches the declared name (ignoring case and separators)",
    exampleKind: "satisfying",
    nonDiscoverable: true,
  },
];

export const namingModule: MeasureModule = { id: "naming", family: "naming", languages: ["typescript", "javascript"], status: "experimental", maxItems: 2 * MAX_ROLES + 1, templates, measure };
