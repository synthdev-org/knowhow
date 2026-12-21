// Sourced-rules PUBLISH SELECTION law (docs/plans/plan-conventions-sourced-rules.md R16/R17/R21/R22; always runs: no database). The REAL harvestRules,
// SyncRules, ConventionRuleAdminService, PublishProfile and renderRulesSection over the in-memory ports, driven by a generated repository (rule docs of
// several classes, near-duplicate restatements across files, a README that restates some rules, CI-enforced commands), random decisions and harvests.
//   1. SUBSET: the published document carries only rules whose stored status is `approved` (so never stale, pending, rejected, suspended);
//   2. CAP: renderRulesSection shows at most min(max, 50) rules and never more than the approved input;
//   3. ORDER: no documented rule is shown before an enforced one, and the shown order is a pure function of the SET (any permutation, same text);
//   4. NO RESTATEMENT: after a complete harvest, no two published sentence rules restate each other (Jaccard >= 0.8) and none restates the README;
//   5. PURE: rendering the same approved set twice, and in a shuffled order, gives byte-identical output.
//   6. NO PUBLICATION FROM A SKIPPED FILE (Gap 2): once a rule-source file holds a secret marker (skipped whole), the next harvest removes it before the harvest,
//      exactly as BuildDeterministicEvidence does, and no stored rule from it stays published, however incomplete that run was.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { ID, rulesWorld, T } from "../packages/conventions/src/app/rules-test-support.ts";
import { MAX_RULES_CEILING } from "../packages/conventions/src/domain/caps.ts";
import { harvestRules, isSkippedFile, type HarvestFile } from "../packages/conventions/src/domain/rules/harvest.ts";
import { jaccard, tokenSet } from "../packages/conventions/src/domain/rules/delivered-set.ts";
import { defangRuleText, pathKeyOf } from "../packages/conventions/src/domain/rules/normalise.ts";
import { renderRulesSection } from "../packages/conventions/src/domain/rules/section.ts";
import { RULE_DECISIONS } from "../packages/conventions/src/domain/rules/transitions.ts";
import type { ConventionRuleRecord } from "../packages/conventions/src/domain/dtos.ts";

const w = (n: number): string => n.toString(26).replace(/[0-9a-p]/g, (c) => String.fromCharCode(97 + parseInt(c, 26))).padStart(4, "q");
// A sentence whose words are unique to index i, so only the deliberate variants below restate each other.
const base = (i: number): string => `Never import ${[0, 1, 2, 3, 4].map((k) => w(i * 5 + k)).join(" ")} please`;
const doc = (...s: string[]): string => `# Rules\n\n${s.map((x) => `- ${x}.`).join("\n")}\n`;
const adr = (s: string): string => `# 2. A\n\nStatus: Accepted\n\n## Decision\n\n${s}.\n`;

const CI = ".github/workflows/ci.yml";
const FILES: HarvestFile[] = [
  { path: "CONTRIBUTING.md", content: doc(base(0), base(1), base(2)) },
  { path: "docs/rules/a.md", content: doc(base(3), base(4)) },
  { path: "packages/x/CLAUDE.md", content: doc(`${base(0)} now`, base(5)) }, // restates 0
  { path: "docs/adr/0002-a.md", content: adr(`${base(1)} now`) }, // restates 1, higher-priority source
  { path: "docs/rules/b.md", content: doc(base(6), base(7), base(8), base(9)) },
  { path: "docs/rules/c.md", content: doc(base(10), base(11)) },
  { path: CI, content: "on: [push]\njobs:\n  t:\n    steps:\n      - run: pnpm run lint:boundary\n      - run: pnpm run typecheck\n" },
  { path: "package.json", content: `{\n  "scripts": {\n    "lint:boundary": "depcruise --config x packages",\n    "typecheck": "tsc -b"\n  }\n}` },
  { path: "docs/rules/d.md", content: doc("Run depcruise before every push to the remote", `${base(12)}`) },
];
const README_LINES = [base(2), base(4), base(7), base(9)];

const shuffle = <T>(xs: readonly T[], seed: number): T[] => {
  const a = [...xs];
  let s = seed >>> 0 || 1;
  for (let i = a.length - 1; i > 0; i--) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; const j = s % (i + 1); [a[i], a[j]] = [a[j]!, a[i]!]; }
  return a;
};

class ConventionsRulesPublishSelectionLaw extends Law {
  w = rulesWorld();
  problems: string[] = [];
  fileMask = 0;
  readmeMask = 0;
  /** True while a stored rule may be missing from the current files: only a COMPLETE harvest guarantees the clustered, README-filtered set. */
  dirty = true;
  currentReadme = "";
  poisonMask = 0;
  /** Paths the LAST harvest removed as skipped whole: no stored rule from one of them may be published afterwards. */
  lastSkipped = new Set<string>();

  override async beforeRun() {
    this.w = rulesWorld();
    this.problems = [];
    this.fileMask = 0;
    this.readmeMask = 0;
    this.dirty = true;
    this.currentReadme = "";
    this.poisonMask = 0;
    this.lastSkipped = new Set();
  }
  given() {}
  override runs() { return 150; }
  override maxActions() { return 30; }

  private files(): HarvestFile[] {
    const out = FILES.flatMap((f, i) => ((this.fileMask >> i) & 1 ? [(this.poisonMask >> i) & 1 ? { ...f, content: `${f.content}\n$ANSIBLE_VAULT;1.1;AES256\n` } : f] : []));
    const lines = README_LINES.filter((_, i) => (this.readmeMask >> i) & 1);
    this.currentReadme = lines.join("\n");
    if (lines.length > 0) out.push({ path: "README.md", content: `# R\n\n${lines.map((l) => `${l}.`).join("\n\n")}\n` });
    return out;
  }
  private async stored(): Promise<ConventionRuleRecord[]> { return (await this.w.rules.list(T, {}, null, 200)).items; }
  private line = (r: ConventionRuleRecord): string => `- "${defangRuleText(r.text)}" - ${defangRuleText(r.path)}:L${r.startLine}-${r.endLine} [`;

  private async checkDocument(when: string) {
    const doc = this.w.content();
    const rules = await this.stored();
    const shown = rules.filter((r) => doc.includes(this.line(r)));
    for (const r of rules) if (r.status !== "approved" && doc.includes(this.line(r))) this.problems.push(`${when}: a ${r.status} rule is published`);
    for (const r of rules) if (this.lastSkipped.has(r.path) && doc.includes(this.line(r))) this.problems.push(`${when}: a rule from the skipped-whole file ${r.path} is published`);
    for (const r of rules) if (r.status === "approved" && !doc.includes(this.line(r)) && rules.filter((x) => x.status === "approved").length <= 30) this.problems.push(`${when}: an approved rule is missing`);
    if (this.dirty) return;
    const sentences = shown.filter((r) => r.unitKind === "sentence");
    for (let i = 0; i < sentences.length; i++) {
      for (let j = i + 1; j < sentences.length; j++) if (jaccard(tokenSet(sentences[i]!.text), tokenSet(sentences[j]!.text)) >= 0.8) this.problems.push(`${when}: two published rules restate each other: "${sentences[i]!.text}" / "${sentences[j]!.text}"`);
      for (const rl of README_LINES) if (this.currentReadme.includes(rl) && jaccard(tokenSet(sentences[i]!.text), tokenSet(rl)) >= 0.8) this.problems.push(`${when}: a published rule restates the README: "${sentences[i]!.text}"`);
    }
  }

  private checkRender(approved: ConventionRuleRecord[], max: number, seed: number) {
    const a = renderRulesSection(approved, { max });
    const ids = new Set(approved.map((r) => r.ruleId));
    if (a.shown.length > Math.min(MAX_RULES_CEILING, Math.max(1, max))) this.problems.push(`${a.shown.length} rules shown over cap ${max}`);
    if (a.shown.some((r) => !ids.has(r.ruleId))) this.problems.push("a shown rule was not in the approved input");
    let seenDocumented = false;
    for (const r of a.shown) {
      if (r.enforcement !== "enforced") seenDocumented = true;
      else if (seenDocumented) this.problems.push("an enforced rule is shown after a documented one");
    }
    const b = renderRulesSection(shuffle(approved, seed), { max });
    if (b.text !== a.text) this.problems.push("rendering depends on input order");
    if (renderRulesSection(approved, { max }).text !== a.text) this.problems.push("rendering is not repeatable");
  }

  actions() {
    return [
      action("setFiles", { mask: Gen.int(0, 2 ** FILES.length - 1), readme: Gen.int(0, 2 ** README_LINES.length - 1) }, async ({ mask, readme }) => { this.fileMask = mask; this.readmeMask = readme; }),
      action("poison", { mask: Gen.int(0, 2 ** FILES.length - 1) }, async ({ mask }) => { this.poisonMask = mask; }),
      action("harvest", { complete: Gen.bool() }, async ({ complete }) => {
        // The evidence stage removes a skipped file BEFORE the harvest and tells sync which ones it removed (by opaque key).
        const all = this.files();
        const skipped = all.filter((f) => isSkippedFile(f.path, f.content ?? ""));
        const h = harvestRules(all.filter((f) => !skipped.includes(f)), { includeExperimental: true });
        this.lastSkipped = new Set(skipped.map((f) => f.path));
        await this.w.harvest(h.units, complete, { skippedPathKeys: skipped.map((f) => pathKeyOf(f.path)), unfinishedPaths: h.unfinishedPaths });
        this.dirty = complete ? false : true;
      }),
      action("decide", { i: Gen.int(0, 60), decision: Gen.choice([...RULE_DECISIONS]) }, async ({ i, decision }) => {
        const rules = await this.stored();
        const r = rules[i % Math.max(1, rules.length)];
        if (r) await this.w.decide(r.ruleId, decision, r.status);
      }),
      action("approveAll", {}, async () => { for (const r of await this.stored()) if (r.status === "pending") await this.w.decide(r.ruleId, "approve", "pending"); }),
      action("publish", {}, async () => {
        await this.w.runs.upsert(T, { profileId: ID, repo: "acme/app", branch: "main", leaseExpiresAt: null });
        await this.w.publishNow();
        await this.checkDocument("after publish");
      }),
      action("render", { max: Gen.int(0, 70), seed: Gen.int(1, 1_000_000) }, async ({ max, seed }) => {
        this.checkRender((await this.stored()).filter((r) => r.status === "approved"), max, seed);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.join("; "));
  }
}

lawTest(() => new ConventionsRulesPublishSelectionLaw());
