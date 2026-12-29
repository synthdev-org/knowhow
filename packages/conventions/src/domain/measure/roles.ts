// Entry 1/2/3/7/8 inputs: architectural role detection from directory names (`layerOf`), plus the inward-edge share from the
// existing layer layering. Fixed generic vocabulary in `catalogues/roles.ts`. Nested roles (`src/features/x/domain`) are not seen.
// Every decision: agent-assessed 2026-12-19; owner may overrule. Kill switch: `roles:*` and `layer:*` in CONVENTIONS_DISABLED_ITEMS.
import type { MeasuredItem } from "../dtos.js";
import { INNER_ROLES, LAYER_RANK, MVC_ROLES, OUTER_ROLES, ROLE_VOCABULARY } from "./catalogues/roles.js";
import type { ClaimTemplate, MeasureContext, MeasureModule } from "./module.js";
import { byString, getOrSet, item } from "./shared.js";

const MIN_PACKAGES_PER_ROLE = 3;
const MIN_INWARD_EDGES = 5;

interface RoleScan {
  /** package -> vocabulary roles seen in its non-test source (names only, so a parse failure does not matter). */
  readonly rolesOf: Map<string, Set<string>>;
  readonly filesIn: Map<string, string[]>;
  ownedFiles: number;
}

function scanRoles(ctx: MeasureContext): RoleScan {
  const scan: RoleScan = { rolesOf: new Map(), filesIn: new Map(), ownedFiles: 0 };
  for (const f of ctx.view.sources) {
    const pkg = ctx.view.unitOf(f.path);
    if (pkg === null) continue;
    scan.ownedFiles++;
    const seen = getOrSet(scan.rolesOf, pkg, () => new Set<string>());
    const role = ctx.view.roleOf(f.path);
    if (role === null) continue;
    if (ROLE_VOCABULARY.has(role)) seen.add(role);
    if (MVC_ROLES.includes(role)) getOrSet(scan.filesIn, role, () => []).push(f.path);
  }
  return scan;
}

function modalSetItem(packages: readonly string[], roleSet: (p: string) => ReadonlySet<string>): MeasuredItem[] {
  const setKey = (p: string): string => [...roleSet(p)].sort(byString).join(",");
  const layered = packages.filter((p) => roleSet(p).size >= 2);
  if (layered.length === 0) return [];
  const counts = new Map<string, number>();
  for (const p of layered) counts.set(setKey(p), (counts.get(setKey(p)) ?? 0) + 1);
  const [modal, n] = [...counts].sort((a, b) => b[1] - a[1] || byString(a[0], b[0]))[0];
  return [item("roles:packages-sharing-modal-layer-set", "packages with at least two top-level layer-named directories using the most common set", n, layered.length, layered.filter((p) => setKey(p) !== modal))];
}

function packageItems(rolesOf: ReadonlyMap<string, ReadonlySet<string>>): MeasuredItem[] {
  const roleSet = (p: string): ReadonlySet<string> => rolesOf.get(p) ?? new Set<string>();
  const packages = [...rolesOf.keys()].sort(byString);
  const m = packages.length;
  if (m === 0) return [];
  const out: MeasuredItem[] = [];
  for (const role of [...ROLE_VOCABULARY].sort(byString)) {
    const having = packages.filter((p) => roleSet(p).has(role));
    if (having.length >= MIN_PACKAGES_PER_ROLE) out.push(item(`roles:packages-with-role:${role}`, `packages with a '${role}' directory`, having.length, m, having));
  }
  const both = packages.filter((p) => INNER_ROLES.some((r) => roleSet(p).has(r)) && OUTER_ROLES.some((r) => roleSet(p).has(r)));
  out.push(item("roles:packages-with-inner-and-outer-roles", "packages with an inner-layer and an outer-layer directory", both.length, m, packages.filter((p) => !both.includes(p))));
  out.push(...modalSetItem(packages, roleSet));
  return out;
}

function fileItems(filesIn: ReadonlyMap<string, string[]>, ownedFiles: number): MeasuredItem[] {
  if (ownedFiles === 0) return [];
  const out: MeasuredItem[] = [];
  for (const role of MVC_ROLES) {
    const files = filesIn.get(role);
    if (files) out.push(item(`roles:files-in-role:${role}`, `non-test source files in a '${role}' directory`, files.length, ownedFiles, files));
  }
  return out;
}

function inwardItems(ctx: MeasureContext): MeasuredItem[] {
  let inward = 0;
  let ranked = 0;
  const outward: string[] = [];
  for (const p of ctx.layerLayering.pairs) {
    const ra = LAYER_RANK[p.a];
    const rb = LAYER_RANK[p.b];
    if (ra === undefined || rb === undefined || ra === rb) continue;
    const [toInner, toOuter, innerName, outerName] = ra > rb ? [p.aToB, p.bToA, p.b, p.a] : [p.bToA, p.aToB, p.a, p.b];
    inward += toInner;
    ranked += toInner + toOuter;
    if (toOuter > 0) outward.push(`${innerName}->${outerName} (${toOuter})`);
  }
  return ranked >= MIN_INWARD_EDGES ? [item("layer:edges-pointing-inward", "import edges between layer-named directories pointing inward", inward, ranked, outward)] : [];
}

function measure(ctx: MeasureContext): MeasuredItem[] {
  const scan = scanRoles(ctx);
  return [...packageItems(scan.rolesOf), ...fileItems(scan.filesIn, scan.ownedFiles), ...inwardItems(ctx)];
}

const packageSubject = "packages with non-test source files";
const t = (match: string | RegExp, kind: string, title: string, subject: string, rest: string | ((tail: string) => string), exampleKind: ClaimTemplate["exampleKind"], nonDiscoverable: boolean, packageScoped = false): ClaimTemplate => ({
  match, kind, title, subject, rest, exampleKind, nonDiscoverable, ...(packageScoped ? { packageScoped } : {}),
});

const templates: readonly ClaimTemplate[] = [
  t(/^roles:packages-with-role:(.+)$/, "roles-package-role", "Directory roles per package", packageSubject, (r) => `have a '${r}' directory`, "satisfying", false, true),
  t("roles:packages-with-inner-and-outer-roles", "roles-inner-outer", "Inner and outer layers", packageSubject, "have both an inner-layer directory (domain, core, entities or model) and an outer-layer directory (adapters, infrastructure, web, http, api or similar)", "exceptions", false, true),
  t("roles:packages-sharing-modal-layer-set", "roles-modal-set", "Uniform layer set", "packages with at least two top-level layer-named directories (directly under the package root or its src or lib directory; nested ones such as adapters/http are not counted)", "use the same set of top-level layer-named directories as the most common set", "exceptions", false, true),
  t(/^roles:files-in-role:(.+)$/, "roles-files-in-role", "Files per MVC role", "non-test source files", (r) => `are in a '${r}' directory`, "satisfying", false),
  t("layer:edges-pointing-inward", "layer-direction", "Layer dependency direction", "import edges between layer-named directories inside packages", "point from an outer layer toward an inner layer", "exceptions", true),
];

export const rolesModule: MeasureModule = { id: "roles", family: "roles", languages: ["typescript", "javascript", "go", "python", "java", "kotlin", "php"], status: "experimental", maxItems: 40, measure, templates };
