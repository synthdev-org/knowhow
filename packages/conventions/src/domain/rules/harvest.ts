// harvestRules: the pure, deterministic, order-independent harvest of verbatim rule units from enforced configs and contributor docs
// (docs/plans/plan-conventions-sourced-rules.md Phase 1). No model, no network, no clock, no filesystem. Every file passes the one skip verdict
// (`skippedWhole`, sensitive names, size cap) before any extractor sees it, and a skipped file's path never appears in any output.
import {
  MAX_INFRA_FILE_CHARS,
  MAX_RULE_CANDIDATES,
  MAX_RULE_CHARS,
  MAX_RULE_SOURCE_FILES,
  MAX_UNITS_PER_FILE,
} from "../caps.js";
import type { RuleSourceClass, RuleUnit } from "../dtos.js";
import { redact } from "../redaction.js";
import { isSensitivePath } from "../sensitive-names.js";
import { skippedWhole } from "../skip-whole.js";
import { classOf, RULE_CLASSES, type RuleClass } from "./classes.js";
import { clusterUnits, SIMILARITY } from "./cluster.js";
import { deliveredSentenceSets, isDeliveredAgentFile, jaccard, tokenSet } from "./delivered-set.js";
import { resolveEnforcement } from "./enforcement.js";
import { extractDocRules } from "./extract-docs.js";
import { extractBiome, extractCi, extractDepCruiser, extractEslint, extractHooks, extractScripts, extractTsconfig, type ExtractResult, type RawUnit } from "./extract-config.js";
import { injectionLike } from "./grammar.js";
import { ruleIdOf, verifyVerbatim } from "./normalise.js";
import { secretShaped } from "./secret-shapes.js";

export type AbstainReason =
  | "skipped_whole" | "secret_like" | "injection_like" | "too_long" | "duplicate_of_delivered" | "already_delivered" | "restates_other_rule"
  | "historical_or_nonnormative" | "class_unreleased" | "file_too_broad" | "cap" | "verbatim_failed"
  // Phase 2 (verify): the shape's referent does not exist in the container, or its population is under MIN_RULE_POPULATION.
  | "referent_missing" | "vacuous"
  // Config entries limited to some files (`files:` in the enclosing eslint object): not a repository-wide rule.
  | "scoped_config";

export interface HarvestFile { path: string; content?: string }
export interface HarvestOptions {
  /** Harvest `experimental` classes too (the evaluation tool). Default false: the product path harvests nothing until a class is released. */
  includeExperimental?: boolean;
  disabledClasses?: readonly RuleSourceClass[];
  /** Keep the abstained units (text and path) in `explained`. Evaluation only; never logged or stored. */
  explain?: boolean;
}
type ByClass<T> = Partial<Record<RuleSourceClass, T>>;
export interface HarvestResult {
  units: RuleUnit[];
  /** Counts only, keyed by class and reason; never a path or a sentence. */
  abstained: ByClass<Partial<Record<AbstainReason, number>>>;
  /** Rule-shaped sentences excluded by X2/X5-X7 (class-level total, R15). */
  grammarExcluded: ByClass<number>;
  /** Rule-source files found per class (`rule_sources_found`, A1). */
  sources: ByClass<number>;
  failedClasses: RuleSourceClass[];
  /**
   * Paths of the NON-skipped rule-source files that were not harvested in full (extractor failed, file too broad, over the file cap, or one of its units cut
   * by the candidate cap). A stored rule from such a path cannot be judged gone, so sync never stales it (R12, per path). A file skipped whole is never here:
   * its path appears nowhere in this result; the caller that removed it passes it to sync itself.
   */
  unfinishedPaths: string[];
  explained?: { reason: AbstainReason; unit: RuleUnit }[];
}

/** The heading chain is stored (never rendered) and hashed into the rule id from the RAW chain; what is stored is capped and dropped whole when it looks secret. */
function safeHeading(h: string): string {
  const red = redact(h, "heading");
  return secretShaped(h) || red.status !== "ok" || Object.keys(red.redactions).length > 0 ? "" : h.slice(0, 300);
}

/** The one skip verdict of the harvest (sensitive name, size cap, secret content). Exported so the caller that removes such a file before the harvest uses the same one. */
export const isSkippedFile = (path: string, content: string): boolean => isSensitivePath(path) || content.length > MAX_INFRA_FILE_CHARS || skippedWhole(path, content);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const CONFIG_RULE_SET: ReadonlySet<RuleSourceClass> = new Set(["dep-cruiser", "eslint", "biome", "tsconfig"]);

function extract(cls: RuleClass, path: string, content: string): ExtractResult & { grammarExcluded: number; nonNormative: number } {
  const lines = content.split("\n").map((l) => l.replace(/\r$/, ""));
  const plain = (r: ExtractResult): ExtractResult & { grammarExcluded: number; nonNormative: number } => ({ ...r, grammarExcluded: 0, nonNormative: 0 });
  switch (cls.id) {
    case "dep-cruiser": return plain(extractDepCruiser(lines));
    case "eslint": return plain(extractEslint(lines));
    case "biome": return plain(extractBiome(lines, MAX_UNITS_PER_FILE));
    case "tsconfig": return plain(extractTsconfig(lines));
    case "ci": return plain(extractCi(lines, path.endsWith(".gitlab-ci.yml")));
    case "hooks": return plain(extractHooks(lines, /(^|\/)\.husky\//.test(path)));
    case "scripts": return plain(extractScripts(lines));
    default: {
      const r = extractDocRules(content, { adr: cls.id === "adr" });
      return { units: r.units, tooBroad: false, tooLong: r.tooLong, grammarExcluded: r.grammarExcluded, nonNormative: r.nonNormative };
    }
  }
}

export function harvestRules(input: readonly HarvestFile[], opts: HarvestOptions = {}): HarvestResult {
  const abstained: HarvestResult["abstained"] = {};
  const grammarExcluded: ByClass<number> = {};
  const sources: ByClass<number> = {};
  const failed = new Set<RuleSourceClass>();
  const unfinished = new Set<string>();
  const explained: NonNullable<HarvestResult["explained"]> = [];
  const bump = (c: RuleSourceClass, r: AbstainReason, n = 1): void => {
    const m = (abstained[c] ??= {});
    m[r] = (m[r] ?? 0) + n;
  };
  const drop = (u: RuleUnit, r: AbstainReason): void => {
    bump(u.sourceClass, r);
    if (opts.explain) explained.push({ reason: r, unit: r === "secret_like" ? { ...u, text: "" } : u }); // a secret-like span is never kept, not even for evaluation
  };

  // One skip verdict, before any extractor: a skipped file contributes nothing, its path included (it is only counted by class).
  const files = input.filter((f): f is { path: string; content: string } => f.content !== undefined).sort((a, b) => cmp(a.path, b.path));
  const safe: { path: string; content: string }[] = [];
  for (const f of files) {
    const cls = classOf(f.path);
    if (isSkippedFile(f.path, f.content)) {
      if (cls) bump(cls.id, "skipped_whole");
      continue;
    }
    safe.push(f);
  }
  const delivered = deliveredSentenceSets(safe);

  const enabled = (c: RuleClass): boolean => (c.status === "released" || opts.includeExperimental === true) && !(opts.disabledClasses ?? []).includes(c.id);
  const matched = safe.flatMap((f) => { const c = classOf(f.path); return c ? [{ f, c }] : []; });
  for (const { c } of matched) sources[c.id] = (sources[c.id] ?? 0) + 1;
  const eligible = matched.filter(({ c }) => enabled(c)).sort((a, b) => a.c.prio - b.c.prio || cmp(a.f.path, b.f.path));
  for (const { c } of matched) if (!enabled(c)) bump(c.id, "class_unreleased");
  for (const { f, c } of eligible.slice(MAX_RULE_SOURCE_FILES)) { bump(c.id, "cap"); unfinished.add(f.path); }

  const all: RuleUnit[] = [];
  for (const { f, c } of eligible.slice(0, MAX_RULE_SOURCE_FILES)) {
    let r: ReturnType<typeof extract>;
    try {
      r = extract(c, f.path, f.content);
    } catch {
      failed.add(c.id); // R26: isolated; the class name only, never content
      unfinished.add(f.path);
      continue;
    }
    if (r.grammarExcluded > 0) grammarExcluded[c.id] = (grammarExcluded[c.id] ?? 0) + r.grammarExcluded;
    if (r.nonNormative > 0) bump(c.id, "historical_or_nonnormative", r.nonNormative);
    if (r.tooLong > 0) bump(c.id, "too_long", r.tooLong);
    if ((r.scoped ?? 0) > 0) bump(c.id, "scoped_config", r.scoped ?? 0);
    let raws: RawUnit[] = r.units;
    if (r.tooBroad || (CONFIG_RULE_SET.has(c.id) && raws.length > MAX_UNITS_PER_FILE)) { bump(c.id, "file_too_broad"); unfinished.add(f.path); continue; }
    if (raws.length > MAX_UNITS_PER_FILE) { bump(c.id, "file_too_broad"); unfinished.add(f.path); raws = raws.slice(0, MAX_UNITS_PER_FILE); }
    const seen = new Set<string>();
    for (const raw of raws) {
      if (typeof raw.text !== "string" || raw.text === "" || !(raw.startLine >= 1) || raw.endLine < raw.startLine) { failed.add(c.id); continue; }
      const unit: RuleUnit = {
        ruleId: ruleIdOf(f.path, raw.headingPath, raw.text),
        text: raw.text, path: f.path, startLine: raw.startLine, endLine: raw.endLine, sourceClass: c.id, unitKind: raw.unitKind, modal: raw.modal,
        enforcement: "documented", gateLinks: [], evidence: [], alsoIn: [], headingPath: safeHeading(raw.headingPath),
      };
      if (seen.has(unit.ruleId)) continue; // X11
      seen.add(unit.ruleId);
      if (unit.text.length > MAX_RULE_CHARS) { drop(unit, "too_long"); continue; }
      if (!verifyVerbatim(f.content, unit)) { drop(unit, "verbatim_failed"); continue; }
      const red = redact(unit.text, "rule");
      if (red.status !== "ok" || Object.keys(red.redactions).length > 0 || secretShaped(unit.text)) { drop(unit, "secret_like"); continue; } // abstained whole, never published redacted
      if (injectionLike(unit.text)) { drop(unit, "injection_like"); continue; }
      all.push(unit);
    }
  }

  resolveEnforcement(all);
  // Cap before the quadratic passes (delivered and cluster comparison): at most MAX_RULE_CANDIDATES per container, strongest sources first (R8).
  all.sort((a, b) => rankOf(a) - rankOf(b) || cmp(a.path, b.path) || a.startLine - b.startLine || cmp(a.ruleId, b.ruleId));
  for (const u of all.splice(MAX_RULE_CANDIDATES)) { drop(u, "cap"); unfinished.add(u.path); }
  const kept: RuleUnit[] = [];
  for (const u of all) {
    if (c_isDelivered(u)) { drop(u, "already_delivered"); continue; }
    if (u.unitKind === "sentence") {
      const t = tokenSet(u.text);
      if (delivered.some((d) => jaccard(d, t) >= SIMILARITY)) { drop(u, "duplicate_of_delivered"); continue; }
    }
    kept.push(u);
  }
  const prio = rankOf;
  const { kept: clustered, restated } = clusterUnits(kept, prio);
  if (restated > 0) {
    const heads = new Set(clustered);
    for (const u of kept) if (!heads.has(u)) drop(u, "restates_other_rule");
  }
  const units = clustered.sort((a, b) => cmp(a.path, b.path) || a.startLine - b.startLine || cmp(a.ruleId, b.ruleId));
  return { units, abstained, grammarExcluded, sources, failedClasses: [...failed].sort(), unfinishedPaths: [...unfinished].sort(), ...(opts.explain ? { explained } : {}) };
}

/** Cluster and cut priority (R17 text: enforced config, then docs/rules and ADRs, then agent files, then other contributor docs). The class table's `prio`
 *  column puts agent files below contributor docs, which contradicts R17's own order; the text wins and the plan records it. */
export function rankOf(u: Pick<RuleUnit, "sourceClass" | "path">): number {
  const cls = RULE_CLASSES.find((c) => c.id === u.sourceClass) ?? RULE_CLASSES[0];
  if (cls.kind === "config") return cls.prio;
  if (u.sourceClass === "adr") return 3;
  if (u.sourceClass === "contributor-doc") return /^docs?\//.test(u.path) ? 3 : 5;
  return 4;
}

// A root auto-loaded agent file is already delivered to the agent (R16): its own rules are abstained, nested ones publish.
const c_isDelivered = (u: RuleUnit): boolean => u.sourceClass === "agent-doc" && isDeliveredAgentFile(u.path);
