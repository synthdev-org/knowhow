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

export function verifyRules(units: readonly RuleUnit[], files: readonly RepoFile[]): VerifyResult {
  const roots = unitRootsFrom(files);
  const packages = workspacePackagesFrom(files);
  const view = buildRepoView(files, roots);
  const ctx = specifierContext(files, roots, packages);
  const sources = view.sources.filter((f) => f.content !== undefined);
  const allPaths = view.files.map((f) => f.path);
  const tokenFiles = new Map<string, Set<string>>();
  const abstained: VerifyResult["abstained"] = {};
  const out: RuleUnit[] = [];

  /** Files (of the population) with a word-bounded occurrence of `token` on a non-comment line; null once the per-container token budget is spent. */
  const filesWith = (token: string): Set<string> | null => {
    const hit = tokenFiles.get(token);
    if (hit) return hit;
    if (tokenFiles.size >= MAX_SHAPE_TOKENS) return null;
    const re = new RegExp(`(?<![A-Za-z0-9_$])${esc(token)}(?![A-Za-z0-9_$])`);
    const set = new Set<string>();
    for (const f of sources) if (view.linesOf(f).some((l) => re.test(l))) set.add(f.path);
    tokenFiles.set(token, set);
    return set;
  };

  const dirExists = (dir: string): boolean => dir !== "" && allPaths.some((p) => p.startsWith(`${dir}/`));
  const asDir = (slot: string): string => (normalize(slot.replace(/^\.\//, "").replace(/\/+$/, "")) ?? "").replace(/^\/+/, "");
  const pkgNamed = (name: string): WorkspacePackage | undefined => packages.find((p) => p.name === name);

  const forbidImport = (m: Extract<ShapeMatch, { shape: "forbid-import" }>): Outcome => {
    const pa = pkgNamed(m.a);
    const aDir = asDir(m.a);
    const aFiles = pa ? sources.filter((f) => view.unitOf(f.path) === pa.root) : dirExists(aDir) ? sources.filter((f) => f.path.startsWith(`${aDir}/`)) : null;
    if (aFiles === null) return { abstain: "referent_missing" };
    const pb = pkgNamed(m.b);
    const bDir = asDir(m.b);
    const bKind = pb ? "pkg" : dirExists(bDir) ? "dir" : null;
    // An external module is "present" when a manifest declares it or any source imports it; otherwise the rule does not apply here.
    const bExternal = bKind === null && (packages.some((p) => p.dependencies.includes(m.b)) || sources.some((f) => view.specifiersOf(f).some((s) => s === m.b || s.startsWith(`${m.b}/`))));
    if (bKind === null && !bExternal) return { abstain: "referent_missing" };
    if (pa && pb && pa.root === pb.root) return null; // a package and itself: not a boundary rule
    if (aFiles.length < MIN_RULE_POPULATION) return { abstain: "vacuous" };
    const imports = (f: RepoFile): boolean =>
      view.specifiersOf(f).some((s) => {
        if (pb) return s === pb.name || s.startsWith(`${pb.name}/`) || resolveSpecifier(f.path, s, ctx)?.toUnit === pb.root;
        if (bKind === "dir") {
          const r = s.startsWith(".") ? normalize(`${dirOf(f.path)}/${s}`) : null;
          return r !== null && (r === bDir || r.startsWith(`${bDir}/`));
        }
        return s === m.b || s.startsWith(`${m.b}/`);
      });
    const importing = aFiles.filter(imports).map((f) => f.path);
    return { evidence: [ev("import-edges", `files in ${m.a} importing ${m.b}`, importing.length, aFiles.length, importing, "S1:forbid-import")] };
  };

  const scanShape = (m: Extract<ShapeMatch, { shape: "forbid-token" | "prefer-over" }>): Outcome => {
    if (sources.length < MIN_RULE_POPULATION) return { abstain: "vacuous" };
    const wanted = m.shape === "forbid-token" ? [m.t] : [m.y, m.x];
    const sets = wanted.map(filesWith);
    if (sets.some((s) => s === null)) return null; // token budget spent: documented-only, never a silent partial count
    const items = wanted.map((tok, i) => ev("token-occurrence", `source files containing ${tok}`, sets[i]!.size, sources.length, sets[i]!, m.shape === "forbid-token" ? "S2:forbid-token" : "S3:prefer-over"));
    if (m.shape === "prefer-over" && items[0]!.numerator === 0 && items[1]!.numerator === 0) return { abstain: "referent_missing" };
    return { evidence: items };
  };

  const tsconfig = (m: Extract<ShapeMatch, { shape: "tsconfig-setting" }>): Outcome => {
    const cfgs = view.files.filter((f) => f.content !== undefined && classOf(f.path)?.id === "tsconfig");
    if (cfgs.length === 0) return { abstain: "referent_missing" };
    const re = new RegExp(`^\\s*"${esc(m.key)}"\\s*:\\s*true\\s*,?\\s*(?://.*)?$`, "m");
    const yes = cfgs.filter((f) => re.test(f.content!));
    return { evidence: [ev("setting-coverage", `tsconfig files setting ${m.key} to true`, yes.length, cfgs.length, cfgs.filter((f) => !yes.includes(f)).map((f) => f.path), "S4:tsconfig-setting")] };
  };

  const gate = (u: RuleUnit): Outcome => {
    const link = u.enforcement === "enforced" ? u.gateLinks[0] : undefined;
    if (!link) return null;
    const how = /^\.github\/workflows\/|^\.gitlab-ci\.yml$/.test(link.path) ? "ci" : "hook";
    return { evidence: [ev("script-gated", `run by ${how} at ${link.path}:L${link.line}`, 1, 1, [], "S5:gate-link")] };
  };

  const framework = (m: Extract<ShapeMatch, { shape: "test-framework" }>): Outcome => {
    const tests = view.tests.filter((f) => f.content !== undefined);
    const uses = (f: RepoFile): boolean => view.specifiersOf(f).some((s) => s === m.f || s.startsWith(`${m.f}/`));
    const yes = tests.filter(uses);
    if (yes.length === 0) return { abstain: "referent_missing" };
    if (tests.length < MIN_RULE_POPULATION) return { abstain: "vacuous" };
    return { evidence: [ev("framework-usage", `test files importing ${m.f}`, yes.length, tests.length, tests.filter((f) => !yes.includes(f)).map((f) => f.path), `test:imports-module:${m.f}`)] };
  };

  for (const u of units) {
    const m = matchShape(u);
    let o: Outcome = null;
    if (m) {
      switch (m.shape) {
        case "forbid-import": o = forbidImport(m); break;
        case "forbid-token":
        case "prefer-over": o = scanShape(m); break;
        case "tsconfig-setting": o = tsconfig(m); break;
        case "gate-link": o = gate(u); break;
        case "test-framework": o = framework(m); break;
      }
    }
    if (o && "abstain" in o) {
      const c = (abstained[u.sourceClass] ??= {});
      c[o.abstain] = (c[o.abstain] ?? 0) + 1;
      continue;
    }
    out.push({ ...u, evidence: o ? o.evidence : [] });
  }
  return { rules: out, abstained };
}
