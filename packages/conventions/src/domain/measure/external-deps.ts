// Measure module `external-deps` (plan-conventions-pattern-catalog.md entry 19; evidences architecture rule 4): external imports
// grouped by directory role. Specifiers come from file TEXT (`view.specifiersOf`: side-effect, re-export, `require`, dynamic forms), because the
// parser's import list omits them (Phase 0 V2); `import type` counts (a library type in `domain` is still a framework type).
// Limits, stated: a non-literal `require(x)`/`import(x)` is invisible (undercount of imports); nested roles (`src/features/x/domain`) are not
// seen; `@/` `~/` `#` specifiers are taken as internal aliases, other aliases count as internal only when `tsconfig paths` resolves them.
// agent-assessed 2026-12-19; owner may overrule (the role vocabulary below is the plan's fixed C5 list, accepted by the orchestrator answers).
import { MAX_STRING_CHARS } from "../caps.js";
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { resolveSpecifier, specifierContext } from "../workspace-packages.js";
import type { MeasureContext, MeasureModule } from "./module.js";
import { byString, discoverable, getOrSet, isArchitecturalRole, isTestSupportPath, item, roleCountsFor, rolesByPackage } from "./shared.js";

const WITHOUT = "deps:role-files-without-external-imports:";
const OTHER_PACKAGES = "deps:role-files-importing-other-packages:";
const CONFINED = "deps:external-modules-confined-to-one-role";

const MIN_ROLE_FILES = 5;
const MIN_MODULE_IMPORTERS = 3;
const MAX_ROLES = 24; // 2 items per role + 1 global stays under maxItems
const MAX_ROLE_CHARS = 60;
const MAX_SPECIFIER_CHARS = 120;
const MAX_NAMES = 3;
const JS_TS = /\.(tsx?|jsx?|mjs|cjs|mts|cts)$/;

// Node core modules by bare name (`node:`-prefixed names are always built-in). A fixed list: the domain layer does not import `node:module`.
const NODE_CORE = new Set(
  "assert async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns domain events fs http http2 https inspector module net os path perf_hooks process punycode querystring readline repl stream string_decoder sys timers tls trace_events tty url util v8 vm wasi worker_threads zlib".split(" "),
);
/** True for a built-in module, unless the repo's manifests declare a package of that name (`events`, `buffer` and `punycode` are also npm packages). */
const isBuiltin = (m: string, declared: ReadonlySet<string>): boolean => m.startsWith("node:") || (NODE_CORE.has(m) && !declared.has(m));

/** The npm package (or built-in) a specifier names, or null when it is a path, an internal alias or a workspace/aliased module. */
function externalModule(file: RepoFile, spec: string, ctx: ReturnType<typeof specifierContext>): string | null {
  if (spec === "" || spec.length > MAX_SPECIFIER_CHARS || /^[./#~]|^@\//.test(spec)) return null;
  if (resolveSpecifier(file.path, spec, ctx) !== null) return null;
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

interface Analysed {
  file: RepoFile;
  role: string;
  pkg: string;
  externals: string[]; // distinct, sorted
}

const names = (xs: readonly string[]): string => xs.slice(0, MAX_NAMES).join(", ");

function analyse(ctx: MeasureContext): Analysed[] {
  const { view } = ctx;
  const spec = specifierContext(view.files, ctx.units, ctx.workspacePackages);
  // A file whose text was not read (sensitive, oversize) or is not TS/JS has no knowable imports: excluded from M, never "pure".
  const rows: Analysed[] = [];
  for (const file of view.parsedSources) {
    if (!JS_TS.test(file.path) || file.content === undefined || file.content.length > MAX_STRING_CHARS || isTestSupportPath(file.path)) continue;
    const pkg = view.unitOf(file.path);
    const role = view.roleOf(file.path);
    if (pkg === null || role === null) continue;
    const externals = new Set<string>();
    for (const s of view.specifiersOf(file)) {
      const m = externalModule(file, s, spec);
      if (m !== null) externals.add(m);
    }
    rows.push({ file, role, pkg, externals: [...externals].sort(byString) });
  }
  return rows;
}

function selectRoles(rows: readonly Analysed[], ctx: MeasureContext): [string, Analysed[]][] {
  const byPackage = rolesByPackage(rows.map((r) => r.file), ctx.view);
  const byRole = new Map<string, Analysed[]>();
  for (const r of rows) if (r.role !== "." && r.role.length <= MAX_ROLE_CHARS && roleCountsFor(r.role, r.pkg, byPackage)) getOrSet(byRole, r.role, () => []).push(r);
  return [...byRole]
    .filter(([role, rs]) => rs.length >= MIN_ROLE_FILES && isArchitecturalRole(role, new Set(rs.map((r) => r.pkg)).size))
    .sort((a, b) => b[1].length - a[1].length || byString(a[0], b[0]))
    .slice(0, MAX_ROLES);
}

function roleItems(roles: readonly [string, Analysed[]][], ctx: MeasureContext): MeasuredItem[] {
  const crossing = new Set(ctx.workspaceImports.map((i) => i.fromPath));
  const crossTarget = new Map<string, string>();
  for (const i of ctx.workspaceImports) if (!crossTarget.has(i.fromPath)) crossTarget.set(i.fromPath, i.toPackage);
  const workspaceNames = new Set(ctx.workspacePackages.map((w) => w.name));
  const out: MeasuredItem[] = [];
  for (const [role, rs] of roles) {
    const impure = rs.filter((r) => r.externals.length > 0);
    out.push(item(`${WITHOUT}${role}`, `source files in '${role}' directories that import no third-party or built-in module`, rs.length - impure.length, rs.length, impure.map((r) => `${r.file.path} -> ${names(r.externals)}`)));
    const cross = rs.filter((r) => crossing.has(r.file.path));
    const crossItem = item(`${OTHER_PACKAGES}${role}`, `source files in '${role}' directories that import another workspace package`, cross.length, rs.length, cross.map((r) => `${r.file.path} -> ${crossTarget.get(r.file.path)}`));
    // FLAG-6: a package's manifest lists the workspace packages it may import, so when every owning package imports another one exactly when it declares one, the manifest predicts the item.
    const owners = new Set(rs.map((r) => r.pkg));
    const predicted = [...owners].every((p) => {
      const manifest = ctx.workspacePackages.find((w) => w.root === p);
      return manifest !== undefined && manifest.dependencies.some((d) => workspaceNames.has(d) && d !== manifest.name) === rs.some((r) => r.pkg === p && crossing.has(r.file.path));
    });
    out.push(predicted ? discoverable(crossItem) : crossItem);
  }
  return out;
}

function confinedItem(rows: readonly Analysed[], ctx: MeasureContext): MeasuredItem {
  const roleSets = new Map<string, Set<string>>();
  const files = new Map<string, Set<string>>();
  for (const r of rows) {
    for (const m of r.externals) {
      getOrSet(roleSets, m, () => new Set<string>()).add(r.role);
      getOrSet(files, m, () => new Set<string>()).add(r.file.path);
    }
  }
  const declared = new Set(ctx.workspacePackages.flatMap((p) => p.dependencies));
  // P6: the sentence says "third-party modules", so a built-in is not in the population (the purity items above name both and keep them).
  const popular = [...files].filter(([m, f]) => f.size >= MIN_MODULE_IMPORTERS && !isBuiltin(m, declared)).map(([m]) => m).sort(byString);
  const confined = popular.filter((m) => (roleSets.get(m) ?? new Set<string>()).size === 1);
  const spread = popular.filter((m) => (roleSets.get(m) ?? new Set<string>()).size > 1);
  return item(CONFINED, "third-party modules imported by at least 3 source files that are imported from a single directory role", confined.length, popular.length, spread.map((m) => `${m} -> ${names([...(roleSets.get(m) ?? new Set<string>())].sort(byString))}`));
}

function measure(ctx: MeasureContext): MeasuredItem[] {
  const rows = analyse(ctx);
  const out = [...roleItems(selectRoles(rows, ctx), ctx), confinedItem(rows, ctx)];
  return out.filter((i) => i.denominator > 0);
}

export const externalDepsModule: MeasureModule = {
  id: "external-deps",
  family: "deps",
  languages: ["typescript", "javascript"],
  status: "experimental",
  maxItems: 50,
  measure,
  templates: [
    { match: CONFINED, kind: "deps-confinement", title: "Third-party module confinement", subject: "third-party modules imported by at least 3 source files", rest: "are imported from a single directory role", exampleKind: "exceptions", nonDiscoverable: true },
    { match: /^deps:role-files-without-external-imports:([\s\S]+)$/, kind: "deps-role-purity", title: "Dependency policy by directory role", subject: (t) => `source files in '${t}' directories`, rest: "import no third-party or built-in module", exampleKind: "exceptions", nonDiscoverable: true },
    { match: /^deps:role-files-importing-other-packages:([\s\S]+)$/, kind: "deps-role-cross-package", title: "Cross-package imports by directory role", subject: (t) => `source files in '${t}' directories`, rest: "import another workspace package", exampleKind: "satisfying", nonDiscoverable: true, packageScoped: true },
  ],
};
