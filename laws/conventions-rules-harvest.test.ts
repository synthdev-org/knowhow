// Sourced-rules harvest law (docs/plans/plan-conventions-sourced-rules.md Phase 1; always runs: no database). The REAL harvestRules over random
// repositories of markdown, JSON, YAML and shell files, with hostile content (control, bidi and zero-width characters, planted secrets, huge lines,
// code fences, URLs, an oversize file, secret-bearing files, flooding past the file cap).
//
// Properties, over whatever file list the run built (checked once per run, on the final list):
//   1. VERBATIM: every unit passes verifyVerbatim against the content of its own path, has a non-empty text and a span of 1..MAX_RULE_SPAN_LINES lines.
//   2. IDEMPOTENT + PURE: harvesting twice gives byte-identical results and never mutates its input.
//   3. ORDER-INDEPENDENT: any permutation of the file list gives the identical result (explained units included).
//   4. SKIPPED WHOLE: a file that skippedWhole / isSensitivePath / the size cap rejects contributes no unit and its path appears nowhere in the result.
//   5. NO SECRET: a planted secret never appears in any unit's text, in its stored heading path, or in any explained secret_like unit.
//   6. BOUNDS: at most MAX_RULE_CANDIDATES units, MAX_RULE_SOURCE_FILES distinct source paths, MAX_UNITS_PER_FILE units per file, MAX_RULE_CHARS per
//      text, unique rule ids, and the whole harvest finishes in bounded time even with 50 KB lines.
//   7. NOT VACUOUS + GATED: an anchor rule in a clean file is always found, and the default (no experimental classes) harvests nothing.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { MAX_INFRA_FILE_CHARS, MAX_RULE_CANDIDATES, MAX_RULE_CHARS, MAX_RULE_SOURCE_FILES, MAX_RULE_SPAN_LINES, MAX_UNITS_PER_FILE } from "../packages/conventions/src/domain/caps.ts";
import { isSensitivePath } from "../packages/conventions/src/domain/sensitive-names.ts";
import { skippedWhole } from "../packages/conventions/src/domain/skip-whole.ts";
import { harvestRules, type HarvestFile } from "../packages/conventions/src/domain/rules/harvest.ts";
import { RULE_CLASSES } from "../packages/conventions/src/domain/rules/classes.ts";
import { verifyVerbatim } from "../packages/conventions/src/domain/rules/normalise.ts";

class Rng {
  constructor(private s: number) {}
  next(n: number): number { this.s = (Math.imul(this.s, 1103515245) + 12345) & 0x7fffffff; return this.s % n; }
  pick<T>(xs: readonly T[]): T { return xs[this.next(xs.length)]!; }
}

// Planted secrets: [the literal, the part that must never survive].
const SECRETS = [
  "ghp_" + "Ab3dE6gH9jK2mN5pQ8sT1v",
  "AKIA" + "ABCDEFGHIJKLMNOP",
  "glpat-" + "x7Yz1Qw3Er5Ty7Ui9Op",
  "npm_" + "aB3dE6gH9jK2mN5pQ8sT1vX4zC7",
  "password=hunter2hunter2", // a bare high-entropy-free word is undetectable by any scanner; only keyword-shaped values are a promise
  "-----BEGIN RSA PRIVATE KEY-----",
  "sk-" + "proj_Zq8Wx3Ec6Rv9Tb2Yn5Um",
];
const SUBJECTS = ["adapters", "the domain package", "default exports", "console.log", "generated files", "snapshot updates", "relative parent imports", "any types"];
const MODALS = ["Never import", "Always avoid", "Do not commit", "You must not use", "Do not add", "Never use", "Always run the full test suite before touching"];
const HOSTILE = ["\u200B", "\u202E", "\u2066", "\u0007", "\u00AD", "\uFEFF", "\u061C", "\u{E0041}", "\u2028", "\u0085", "\t", "\r"];
const WORDS = ["`code`", "**bold**", "http://evil.example/a?b=c", "www.example.com", "<img src=x onerror=1>", "[link](http://x.example)", "|", "\\", "{{x}}", "\"q\"", "caf\u00e9"];

const ruleSentence = (r: Rng): string => `${r.pick(MODALS)} ${r.pick(SUBJECTS)} ${r.pick(WORDS)} in ${r.pick(SUBJECTS)} ${r.next(1000)}.`;
const hostile = (r: Rng, s: string): string => {
  if (r.next(3) !== 0) return s;
  const at = r.next(s.length + 1);
  return s.slice(0, at) + r.pick(HOSTILE) + s.slice(at);
};
const hugeLine = (r: Rng): string => `${r.pick(MODALS)} ${r.pick(SUBJECTS)} ${"x".repeat(50_000)}.`;

function markdown(r: Rng): string {
  const out: string[] = [`# ${r.pick(["Rules", "Contributing", "Conventions"])} ${r.pick(HOSTILE)}`, ""];
  for (let i = 0, n = 2 + r.next(10); i < n; i++) {
    switch (r.next(10)) {
      case 0: out.push("```", ruleSentence(r), "```"); break;
      case 1: out.push(`## ${r.pick(["Do not", "Notes", "Security"])} ${r.pick(SECRETS)}`); break;
      case 2: out.push(`- Never commit ${r.pick(SECRETS)} to the repository.`); break;
      case 3: out.push(hugeLine(r)); break;
      case 4: out.push(`${ruleSentence(r)} ${ruleSentence(r)}`); break;
      case 5: out.push(`password=${r.pick(SECRETS)}, do not paste it. ${ruleSentence(r)}`); break;
      case 6: out.push(`| ${ruleSentence(r)} | b |`); break;
      default: out.push(`- ${hostile(r, ruleSentence(r))}`);
    }
    if (r.next(3) === 0) out.push("");
  }
  return out.join(r.next(4) === 0 ? "\r\n" : "\n");
}
const jsonFile = (r: Rng, kind: "pkg" | "biome" | "ts"): string => {
  const scripts = Object.fromEntries(Array.from({ length: 1 + r.next(8) }, (_, i) => [`s${i}`, r.pick(["eslint .", "vitest run", "tsc --noEmit", `deploy --token ${r.pick(SECRETS)}`, hostile(r, "biome check ."), "x".repeat(r.next(3) ? 10 : 50_000)])]));
  const body = kind === "pkg" ? { name: "x", scripts }
    : kind === "biome" ? { linter: { rules: { style: { noNonNullAssertion: r.pick(["error", "off"]), useConst: "error" } } } }
    : { compilerOptions: { strict: r.next(2) === 0, noUncheckedIndexedAccess: true, paths: { "@x/*": [r.pick(SECRETS)] } } };
  return JSON.stringify(body, null, r.next(2) ? 2 : 4) + "\n";
};
const workflow = (r: Rng, withSecret: boolean): string =>
  ["name: ci", "on: [push]", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - run: pnpm install", `      - run: pnpm ${r.pick(["lint", "test", "typecheck"])}`, ...(withSecret ? [`      - run: curl -H "Authorization: Bearer ${r.pick(SECRETS)}" x`, "kind: Secret"] : [])].join("\n") + "\n";
const hook = (r: Rng): string => `#!/bin/sh\n${hostile(r, "pnpm lint-staged")}\n${r.next(2) ? "pnpm test" : "echo ok"}\n`;

interface Spec { path: string; build: (r: Rng) => string }
const SPECS: readonly ((k: number) => Spec)[] = [
  (k) => ({ path: `docs/rules/zq${k}x.md`, build: markdown }),
  (k) => ({ path: `zq${k}x/CONTRIBUTING.md`, build: markdown }),
  (k) => ({ path: `zq${k}x/AGENTS.md`, build: markdown }),
  (k) => ({ path: `docs/adr/00${k % 10}-zq${k}x.md`, build: (r) => `# ADR\n\nStatus: Accepted\n\n## Decision\n\n${markdown(r)}` }),
  (k) => ({ path: `zq${k}x/package.json`, build: (r) => jsonFile(r, "pkg") }),
  (k) => ({ path: `zq${k}x/biome.json`, build: (r) => jsonFile(r, "biome") }),
  (k) => ({ path: `zq${k}x/tsconfig.json`, build: (r) => jsonFile(r, "ts") }),
  (k) => ({ path: `.github/workflows/zq${k}x.yml`, build: (r) => workflow(r, r.next(3) === 0) }),
  (k) => ({ path: `zq${k}x/.husky/pre-commit`, build: hook }),
  // Always skipped whole: secret-bearing name; a secret marker in a non-source file; the size cap.
  (k) => ({ path: `docs/rules/zq${k}x/.env`, build: markdown }),
  (k) => ({ path: `docs/rules/zq${k}x-vault.md`, build: (r) => `kind: Secret\n${markdown(r)}` }),
  (k) => ({ path: `zq${k}x/CONTRIBUTING.md`, build: (r) => `${markdown(r)}\n${"filler line without any rule in it\n".repeat(Math.ceil((MAX_INFRA_FILE_CHARS + 10) / 35))}` }),
];
const ANCHOR: HarvestFile = { path: "docs/rules/anchor.md", content: "# Rules\n\n- Never import adapters from the domain layer.\n" };
const ANCHOR_TEXT = "Never import adapters from the domain layer.";
const OPTS = { includeExperimental: true, explain: true } as const;

// Exact cap boundaries, independent of the random run (clustering thins random floods below both caps, so an off-by-one in either cap hid): units that
// share no words cannot restate each other, so the caps alone decide the count. Files cap: MAX+1 one-rule files -> exactly MAX harvested, the last by path
// left unfinished. Candidate cap: units spread over files, more than MAX_RULE_CANDIDATES -> exactly MAX_RULE_CANDIDATES kept.
function capBoundaryProblems(): string[] {
  const p: string[] = [];
  const unique = (tag: string, i: number): string => `- Never use ${tag}${i}a ${tag}${i}b ${tag}${i}c.`;
  const many = Array.from({ length: MAX_RULE_SOURCE_FILES + 1 }, (_, i) => ({ path: `docs/rules/f${String(i).padStart(4, "0")}.md`, content: `# R\n\n${unique("file", i)}\n` }));
  const a = harvestRules(many, { includeExperimental: true });
  if (a.units.length !== MAX_RULE_SOURCE_FILES) p.push(`file cap: ${a.units.length} units from ${many.length} one-rule files, expected exactly ${MAX_RULE_SOURCE_FILES}`);
  if (!a.unfinishedPaths.includes(many[MAX_RULE_SOURCE_FILES]!.path)) p.push("file cap: the file past the cap is not reported unfinished");
  const per = MAX_UNITS_PER_FILE;
  const files = Array.from({ length: Math.ceil(MAX_RULE_CANDIDATES / per) + 1 }, (_, i) => ({ path: `docs/rules/g${String(i).padStart(3, "0")}.md`, content: `# R\n\n${Array.from({ length: per }, (_, k) => unique(`cand${i}x`, k)).join("\n")}\n` }));
  const b = harvestRules(files, { includeExperimental: true });
  if (b.units.length !== MAX_RULE_CANDIDATES) p.push(`candidate cap: ${b.units.length} units from ${files.length * per} unique rules, expected exactly ${MAX_RULE_CANDIDATES}`);
  return p;
}
const CAP_PROBLEMS = capBoundaryProblems();

const isSkipped = (f: HarvestFile): boolean => isSensitivePath(f.path) || (f.content?.length ?? 0) > MAX_INFRA_FILE_CHARS || skippedWhole(f.path, f.content);
const pathSeen = (path: string, json: string): boolean => json.includes(JSON.stringify(path).slice(1, -1));

class ConventionsRulesHarvestLaw extends Law {
  files: HarvestFile[] = [];
  problems: string[] = [];
  counter = 0;

  override async beforeRun() {
    this.files = [ANCHOR];
    this.problems = [];
    this.counter = 0;
  }
  given() {}
  override runs() { return 60; }
  override maxActions() { return 10; }

  actions() {
    return [
      action("addFile", { spec: Gen.int(0, SPECS.length - 1), seed: Gen.int(1, 1_000_000) }, async ({ spec, seed }) => {
        const s = SPECS[spec]!(this.counter++);
        this.files.push({ path: s.path, content: s.build(new Rng(seed)) });
      }),
      action("addUnreadable", { spec: Gen.int(0, SPECS.length - 1) }, async ({ spec }) => { this.files.push({ path: SPECS[spec]!(this.counter++).path }); }),
      // More rule-source files than the cap, each with several rules: the candidate and file caps must hold.
      action("flood", { seed: Gen.int(1, 1_000_000), files: Gen.int(MAX_RULE_SOURCE_FILES - 5, MAX_RULE_SOURCE_FILES + 40), per: Gen.int(1, 3) }, async ({ seed, files, per }) => {
        const r = new Rng(seed);
        for (let i = 0; i < files; i++) this.files.push({ path: `docs/rules/zq${this.counter++}x.md`, content: `# R\n\n${Array.from({ length: per }, (_, k) => k).map((k) => `- ${r.pick(MODALS)} ${r.pick(SUBJECTS)} flood${seed}x${i}x${k}.`).join("\n")}\n` });
      }),
      // The same rule written several times under one heading (one rule id): it must surface once.
      action("repeatedRule", { seed: Gen.int(1, 1_000_000), times: Gen.int(2, 5) }, async ({ seed, times }) => {
        const line = `- ${new Rng(seed).pick(MODALS)} ${new Rng(seed + 1).pick(SUBJECTS)} repeat${seed}.`;
        this.files.push({ path: `docs/rules/zq${this.counter++}x.md`, content: `# R\n\n${Array.from({ length: times }, () => line).join("\n")}\n` });
      }),
      action("manyUnitsInOneFile", { seed: Gen.int(1, 1_000_000) }, async ({ seed }) => {
        const r = new Rng(seed);
        this.files.push({ path: `docs/rules/zq${this.counter++}x.md`, content: `# R\n\n${Array.from({ length: MAX_UNITS_PER_FILE * 2 }, (_, i) => `- ${r.pick(MODALS)} ${r.pick(SUBJECTS)} many${seed}x${i}.`).join("\n")}\n` });
      }),
    ];
  }

  check(c: C) {
    const p = this.problems;
    p.push(...CAP_PROBLEMS);
    const files = this.files;
    const snapshot = JSON.stringify(files);
    const t0 = Date.now();
    const a = harvestRules(files, OPTS);
    const ms = Date.now() - t0;
    const ja = JSON.stringify(a);
    const content = new Map(files.map((f) => [f.path, f.content]));

    if (ms > 20_000) p.push(`harvest took ${ms}ms`);
    if (JSON.stringify(files) !== snapshot) p.push("harvestRules mutated its input");
    if (JSON.stringify(harvestRules(files, OPTS)) !== ja) p.push("not idempotent: two harvests of the same list differ");
    const r = new Rng(files.length * 7919 + 1);
    const shuffled = [...files];
    for (let i = shuffled.length - 1; i > 0; i--) { const j = r.next(i + 1); [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!]; }
    if (JSON.stringify(harvestRules(shuffled, OPTS)) !== ja) p.push("order-dependent: a permutation of the file list changes the result");
    if (harvestRules(files).units.some((u) => !RULE_CLASSES.some((c) => c.id === u.sourceClass && c.status === "released"))) p.push("default options harvested a unit of an experimental class");

    const perFile = new Map<string, number>();
    const ids = new Set<string>();
    for (const u of a.units) {
      const src = content.get(u.path);
      if (src === undefined) { p.push(`unit path ${u.path} is not an input with content`); continue; }
      if (isSkipped({ path: u.path, content: src })) p.push(`unit from a skipped-whole file ${u.path}`);
      if (!verifyVerbatim(src, u)) p.push(`unit not verbatim: ${JSON.stringify(u.text.slice(0, 80))} ${u.path}:${u.startLine}-${u.endLine}`);
      if (u.text === "" || u.text.length > MAX_RULE_CHARS) p.push(`unit text length ${u.text.length}`);
      if (u.startLine < 1 || u.endLine < u.startLine || u.endLine - u.startLine + 1 > MAX_RULE_SPAN_LINES) p.push(`unit span ${u.startLine}-${u.endLine}`);
      if (ids.has(u.ruleId)) p.push(`duplicate ruleId ${u.ruleId}`);
      ids.add(u.ruleId);
      perFile.set(u.path, (perFile.get(u.path) ?? 0) + 1);
      for (const s of SECRETS) if (u.text.includes(s) || u.headingPath.includes(s)) p.push(`a planted secret reached a unit (${s.slice(0, 6)}...) ${u.path}`);
    }
    for (const e of a.explained ?? []) if (e.reason === "secret_like" && e.unit.text !== "") p.push("an explained secret_like unit kept its text");
    if (a.units.length > MAX_RULE_CANDIDATES) p.push(`${a.units.length} units exceeds MAX_RULE_CANDIDATES`);
    if (perFile.size > MAX_RULE_SOURCE_FILES) p.push(`${perFile.size} source files exceeds MAX_RULE_SOURCE_FILES`);
    for (const [path, n] of perFile) if (n > MAX_UNITS_PER_FILE) p.push(`${n} units from ${path} exceeds MAX_UNITS_PER_FILE`);

    for (const f of files) if (f.content !== undefined && isSkipped(f) && pathSeen(f.path, ja)) p.push(`skipped-whole path ${f.path} appears in the result`);
    if (!a.units.some((u) => u.text === ANCHOR_TEXT)) p.push("the anchor rule in a clean file was not harvested (vacuous harvest)");

    c.verify(p.length === 0, p.slice(0, 6).join("\n"));
  }
}

lawTest(() => new ConventionsRulesHarvestLaw());
