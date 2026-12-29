// verifyRules: the harvest's candidates, checked against the container (docs/plans/plan-conventions-sourced-rules.md Phase 2, "Verification layer").
// The existing legacy primitives are reused (`unitRootsFrom`, `workspacePackagesFrom`, `specifierContext`/`resolveSpecifier`, the RepoView line scan);
// no `experimental` catalog module is called, so no unreleased number can reach a rule. Pure and deterministic: no model, clock, network or filesystem.
//
// What it does, per shape (shapes.ts): resolve every slot, count the population, attach an evidence item with its EXCEPTIONS listed, or ABSTAIN
// the rule (`referent_missing`: a slot names a package, directory or module that does not exist here; `vacuous`: fewer than MIN_RULE_POPULATION
// units to test). A rule with no shape keeps `evidence = []` and is documented-only (still publishable). It never changes a rule's text.
import { MAX_RULE_EVIDENCE_EXAMPLES, MAX_SHAPE_TOKENS, MIN_RULE_POPULATION } from "../caps.js";
import type { RepoFile, RuleEvidenceItem, RuleSourceClass, RuleUnit } from "../dtos.js";
import { buildRepoView } from "../measure/repo-view.js";
import { normalize, resolveSpecifier, specifierContext, unitRootsFrom, workspacePackagesFrom, type WorkspacePackage } from "../workspace-packages.js";
import { classOf } from "./classes.js";
import type { AbstainReason } from "./harvest.js";
import { matchShape, type ShapeMatch } from "./shapes.js";

export interface VerifyResult {
  rules: RuleUnit[];
  /** Counts by class and reason only; never a path or a sentence. */
  abstained: Partial<Record<RuleSourceClass, Partial<Record<AbstainReason, number>>>>;
}

type Outcome = { evidence: RuleEvidenceItem[] } | { abstain: "referent_missing" | "vacuous" } | null;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const dirOf = (p: string): string => p.split("/").slice(0, -1).join("/");
const ev = (kind: RuleEvidenceItem["kind"], label: string, numerator: number, denominator: number, examples: Iterable<string>, measuredBy: string): RuleEvidenceItem => ({
  kind,
  label,
  numerator,
  denominator,
  examples: [...new Set(examples)].sort(cmp).slice(0, MAX_RULE_EVIDENCE_EXAMPLES),
  measuredBy,
});

type View = ReturnType<typeof buildRepoView>;
interface Env {
  view: View;
  packages: readonly WorkspacePackage[];
  ctx: ReturnType<typeof specifierContext>;
  sources: readonly RepoFile[];
  allPaths: readonly string[];
  tokenFiles: Map<string, Set<string>>;
}

/** Files (of the population) with a word-bounded occurrence of `token` on a non-comment line; null once the per-container token budget is spent. */
function filesWith(env: Env, token: string): Set<string> | null {
  const hit = env.tokenFiles.get(token);
  if (hit) return hit;
  if (env.tokenFiles.size >= MAX_SHAPE_TOKENS) return null;
  const re = new RegExp(`(?<![A-Za-z0-9_$])${esc(token)}(?![A-Za-z0-9_$])`);
  const set = new Set<string>();
  for (const f of env.sources) if (env.view.linesOf(f).some((l) => re.test(l))) set.add(f.path);
  env.tokenFiles.set(token, set);
  return set;
}

const dirExists = (env: Env, dir: string): boolean => dir !== "" && env.allPaths.some((p) => p.startsWith(`${dir}/`));
const asDir = (slot: string): string => (normalize(slot.replace(/^\.\//, "").replace(/\/+$/, "")) ?? "").replace(/^\/+/, "");
const isUnder = (s: string, name: string): boolean => s === name || s.startsWith(`${name}/`);

function populationOf(env: Env, pa: WorkspacePackage | undefined, aDir: string): RepoFile[] | null {
  if (pa) return env.sources.filter((f) => env.view.unitOf(f.path) === pa.root);
  return dirExists(env, aDir) ? env.sources.filter((f) => f.path.startsWith(`${aDir}/`)) : null;
}

function importsTarget(env: Env, f: RepoFile, s: string, b: string, pb: WorkspacePackage | undefined, bDir: string, bKind: "pkg" | "dir" | null): boolean {
  if (pb) return isUnder(s, pb.name) || resolveSpecifier(f.path, s, env.ctx)?.toUnit === pb.root;
  if (bKind === "dir") {
    const r = s.startsWith(".") ? normalize(`${dirOf(f.path)}/${s}`) : null;
    return r !== null && isUnder(r, bDir);
  }
  return isUnder(s, b);
}

function forbidImport(env: Env, m: Extract<ShapeMatch, { shape: "forbid-import" }>): Outcome {
  const pa = env.packages.find((p) => p.name === m.a);
  const aDir = asDir(m.a);
  const aFiles = populationOf(env, pa, aDir);
  if (aFiles === null) return { abstain: "referent_missing" };
  const pb = env.packages.find((p) => p.name === m.b);
  const bDir = asDir(m.b);
  const bKind = pb ? "pkg" : dirExists(env, bDir) ? "dir" : null;
  // An external module is "present" when a manifest declares it or any source imports it; otherwise the rule does not apply here.
  const bExternal = bKind === null && (env.packages.some((p) => p.dependencies.includes(m.b)) || env.sources.some((f) => env.view.specifiersOf(f).some((s) => isUnder(s, m.b))));
  if (bKind === null && !bExternal) return { abstain: "referent_missing" };
  if (pa && pb && pa.root === pb.root) return null; // a package and itself: not a boundary rule
  if (aFiles.length < MIN_RULE_POPULATION) return { abstain: "vacuous" };
  const imports = (f: RepoFile): boolean => env.view.specifiersOf(f).some((s) => importsTarget(env, f, s, m.b, pb, bDir, bKind));
  const importing = aFiles.filter(imports).map((f) => f.path);
  return { evidence: [ev("import-edges", `files in ${m.a} importing ${m.b}`, importing.length, aFiles.length, importing, "S1:forbid-import")] };
}

function scanShape(env: Env, m: Extract<ShapeMatch, { shape: "forbid-token" | "prefer-over" }>): Outcome {
  if (env.sources.length < MIN_RULE_POPULATION) return { abstain: "vacuous" };
  const wanted = m.shape === "forbid-token" ? [m.t] : [m.y, m.x];
  const sets = wanted.map((t) => filesWith(env, t));
  if (sets.some((s) => s === null)) return null; // token budget spent: documented-only, never a silent partial count
  const measuredBy = m.shape === "forbid-token" ? "S2:forbid-token" : "S3:prefer-over";
  const items = wanted.map((tok, i) => ev("token-occurrence", `source files containing ${tok}`, sets[i]!.size, env.sources.length, sets[i]!, measuredBy));
  if (m.shape === "prefer-over" && items[0].numerator === 0 && items[1].numerator === 0) return { abstain: "referent_missing" };
  return { evidence: items };
}

function tsconfig(env: Env, m: Extract<ShapeMatch, { shape: "tsconfig-setting" }>): Outcome {
  const cfgs = env.view.files.filter((f) => f.content !== undefined && classOf(f.path)?.id === "tsconfig");
  if (cfgs.length === 0) return { abstain: "referent_missing" };
  const re = new RegExp(`^\\s*"${esc(m.key)}"\\s*:\\s*true\\s*,?\\s*(?://.*)?$`, "m");
  const yes = cfgs.filter((f) => re.test(f.content!));
  return { evidence: [ev("setting-coverage", `tsconfig files setting ${m.key} to true`, yes.length, cfgs.length, cfgs.filter((f) => !yes.includes(f)).map((f) => f.path), "S4:tsconfig-setting")] };
}

function gate(u: RuleUnit): Outcome {
  const link = u.enforcement === "enforced" ? u.gateLinks[0] : undefined;
  if (!link) return null;
  const how = /^\.github\/workflows\/|^\.gitlab-ci\.yml$/.test(link.path) ? "ci" : "hook";
  return { evidence: [ev("script-gated", `run by ${how} at ${link.path}:L${link.line}`, 1, 1, [], "S5:gate-link")] };
}

function framework(env: Env, m: Extract<ShapeMatch, { shape: "test-framework" }>): Outcome {
  const tests = env.view.tests.filter((f) => f.content !== undefined);
  const uses = (f: RepoFile): boolean => env.view.specifiersOf(f).some((s) => isUnder(s, m.f));
  const yes = tests.filter(uses);
  if (yes.length === 0) return { abstain: "referent_missing" };
  if (tests.length < MIN_RULE_POPULATION) return { abstain: "vacuous" };
  return { evidence: [ev("framework-usage", `test files importing ${m.f}`, yes.length, tests.length, tests.filter((f) => !yes.includes(f)).map((f) => f.path), `test:imports-module:${m.f}`)] };
}

function outcomeFor(env: Env, u: RuleUnit): Outcome {
  const m = matchShape(u);
  if (!m) return null;
  switch (m.shape) {
    case "forbid-import": return forbidImport(env, m);
    case "forbid-token":
    case "prefer-over": return scanShape(env, m);
    case "tsconfig-setting": return tsconfig(env, m);
    case "gate-link": return gate(u);
    case "test-framework": return framework(env, m);
  }
}

export function verifyRules(units: readonly RuleUnit[], files: readonly RepoFile[]): VerifyResult {
  const roots = unitRootsFrom(files);
  const packages = workspacePackagesFrom(files);
  const view = buildRepoView(files, roots);
  const env: Env = { view, packages, ctx: specifierContext(files, roots, packages), sources: view.sources.filter((f) => f.content !== undefined), allPaths: view.files.map((f) => f.path), tokenFiles: new Map() };
  const abstained: VerifyResult["abstained"] = {};
  const out: RuleUnit[] = [];
  for (const u of units) {
    const o = outcomeFor(env, u);
    if (o && "abstain" in o) {
      const c = (abstained[u.sourceClass] ??= {});
      c[o.abstain] = (c[o.abstain] ?? 0) + 1;
      continue;
    }
    out.push({ ...u, evidence: o ? o.evidence : [] });
  }
  return { rules: out, abstained };
}
