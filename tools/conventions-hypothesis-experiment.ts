// Imports go through each package's barrel by relative path: the root package.json lists only the workspace packages the older tools use.
// OFFLINE experiment entry point for the Propose-and-Measure LLM design (docs/specs/spec-codebase-conventions.md, decision
// log 2026-12-19). Not wired into apps/server, not a module, no database: it reads a checkout from disk, builds the same
// deterministic evidence the product builds, and (only for `run`) asks the project's own FeihoaChatModel for hypotheses.
// The pass bar and the arm composition are pre-registered in that decision log and are NOT in this file's power to change.
//
//   tsx tools/conventions-hypothesis-experiment.ts arm0     --repo <dir> --name <n> --out <dir> [--exclude <regex>]...
//   tsx tools/conventions-hypothesis-experiment.ts spike    --repo <dir> --name <n> [--exclude <regex>]...     model-free feasibility gate (step 0)
//   tsx tools/conventions-hypothesis-experiment.ts enumerate --repo <dir> --name <n> [--exclude <regex>]...   model-free upper bound of the DSL
//   tsx tools/conventions-hypothesis-experiment.ts addendum [--out <file>]                                       emit the rubric v3 addendum
//   doppler run --project knowhow --config dev -- tsx tools/conventions-hypothesis-experiment.ts run \
//       --repo <dir> --name <n> --variant A|B --seed <int> --out <dir> --yes-call-the-model [--exclude <regex>]...
//
// `run` makes EXACTLY two sequential model calls (round 1, round 2) and sends only the sheet (names and counts). It prints
// no secret. One (variant, seed) per invocation, so the caller keeps the budget (8 calls per repo) and the one-at-a-time rule.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { TreeSitterCodeParser, TypeScriptCrossFileResolver, type CrossFileResolver } from "../packages/code-analysis/src/index.js";
import {
  assembleProfileClaims,
  BuildDeterministicEvidence,
  buildHypothesisCorpus,
  buildHypothesisSheet,
  composeArm1Claims,
  describeHypothesis,
  DEFAULT_CALL_TIMEOUT_MS,
  MAX_HYPOTHESIS_CLAIMS,
  measureHypothesis,
  MineHypotheses,
  MIN_HYPOTHESIS_UNITS,
  MIN_LIFT,
  MIN_TARGET_OCCURRENCES,
  promptTemplate,
  PROVENANCES,
  promptTemplateHash,
  PROMPT_VARIANTS,
  renderSheet,
  selectHypothesisClaims,
  SYMBOL_KINDS,
  type ConventionHypothesisProposer,
  type Hypothesis,
  type HypothesisCorpus,
  type HypothesisPredicate,
  type HypothesisScope,
  type HypothesisSheet,
  type MeasuredHypothesis,
  type PromptVariant,
} from "../packages/conventions/src/index.js";
import type { EvidenceBundle, StructuredLog } from "../packages/conventions/src/index.js";
import type { CodeContainerFileMetadata, CodeContainerReader, CodeContainerScope, OffLoopCodeParser, OffLoopParseResult } from "../packages/indexing/src/index.js";
import { FeihoaChatModel } from "../packages/llm-provider/src/index.js";

// ---------------------------------------------------------------------------------------------------------------------
// A checkout on disk as a CodeContainerReader + OffLoopCodeParser (the only part of the pipeline that is not the product's own).
// ---------------------------------------------------------------------------------------------------------------------

const LANGUAGES: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", go: "go", php: "php", java: "java", kt: "kotlin", json: "json", yml: "yaml", yaml: "yaml", md: "markdown", sql: "sql", toml: "toml", xml: "xml", gradle: "gradle", sh: "shell",
};
const SKIP_DIRS = /(^|\/)(node_modules|dist|build|coverage|\.git|\.next|\.turbo|out)\//;
const SKIP_FILES = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/;
const MAX_FILE_BYTES = 1_000_000;

export function listCheckoutFiles(root: string, excludes: readonly RegExp[]): string[] {
  const out = execFileSync("git", ["-C", root, "ls-files", "-co", "--exclude-standard", "-z"], { maxBuffer: 256 * 1024 * 1024 }).toString("utf8");
  return out
    .split("\0")
    .filter((p) => p !== "" && !SKIP_DIRS.test(p) && !SKIP_FILES.test(p) && (LANGUAGES[p.split(".").pop() ?? ""] ?? "") !== "" && !excludes.some((re) => re.test(p)))
    .filter((p) => {
      try {
        return statSync(join(root, p)).size <= MAX_FILE_BYTES;
      } catch {
        return false; // listed by git but deleted in the working tree
      }
    })
    .sort();
}

export function checkoutReader(root: string, excludes: readonly RegExp[]): Pick<CodeContainerReader, "readMetadata" | "readContentBatch"> {
  const paths = listCheckoutFiles(root, excludes);
  const meta: CodeContainerFileMetadata[] = paths.map((path) => ({ sourceID: path, path, language: LANGUAGES[path.split(".").pop()!]!, sizeBytes: statSync(join(root, path)).size, contentHash: "" }));
  return {
    readMetadata: async (_scope, maxFiles) => ({ files: meta.slice(0, maxFiles), includedFileCount: meta.length, truncated: meta.length > maxFiles, contextDefaults: null }),
    readContentBatch: async (_scope, ids, maxBytes) => {
      const files: { sourceID: string; content: string }[] = [];
      const omitted: string[] = [];
      let total = 0;
      for (const id of ids) {
        const content = readFileSync(join(root, id), "utf8");
        total += Buffer.byteLength(content, "utf8");
        if (total > maxBytes) omitted.push(id);
        else files.push({ sourceID: id, content });
      }
      return { files, omittedSourceIDs: omitted };
    },
  };
}

export async function treeSitterParser(languages: readonly string[]): Promise<{ parser: OffLoopCodeParser; codeParser: TreeSitterCodeParser }> {
  const codeParser = new TreeSitterCodeParser();
  for (const l of languages) await codeParser.preloadLanguage?.(l);
  const parser: OffLoopCodeParser = {
    async parseFiles(files, timeoutMicros): Promise<OffLoopParseResult> {
      const parsed: OffLoopParseResult["parsed"] = [];
      const failed: OffLoopParseResult["failed"] = [];
      for (const f of [...files].sort((a, b) => (a.sourceID < b.sourceID ? -1 : 1))) {
        const analysis = codeParser.parseFile({ content: f.content, language: f.language, path: f.path, repo: f.repo, branch: f.branch, timeoutMicros });
        if (analysis) parsed.push({ sourceID: f.sourceID, analysis });
        else failed.push({ sourceID: f.sourceID, reason: "unparsed" });
      }
      return { parsed, failed };
    },
  };
  return { parser, codeParser };
}

const SILENT: StructuredLog = { event: () => {} };

export interface Subject {
  name: string;
  bundle: EvidenceBundle;
  corpus: HypothesisCorpus;
  arm0Claims: ReturnType<typeof assembleProfileClaims>["claims"];
}

export async function loadSubject(name: string, root: string, excludes: readonly RegExp[]): Promise<Subject> {
  const { parser, codeParser } = await treeSitterParser(["typescript", "javascript", "python", "go", "php", "java", "kotlin"]);
  const resolvers: CrossFileResolver[] = [new TypeScriptCrossFileResolver({ codeParser })];
  const evidence = new BuildDeterministicEvidence({ reader: checkoutReader(root, excludes), parser, resolvers, log: SILENT });
  const scope: CodeContainerScope = { tenantId: "offline", repo: name, branch: "main", excludePathRegexes: [] };
  const collected = await evidence.collect(scope);
  const corpus = buildHypothesisCorpus(collected.files, collected.units, collected.workspacePackages);
  return { name, bundle: collected.bundle, corpus, arm0Claims: assembleProfileClaims(collected.bundle).claims };
}

// ---------------------------------------------------------------------------------------------------------------------
// The offline proposer: the project's FeihoaChatModel, one call at a time. Tolerant of the transport's habits (a reasoning
// block, a code fence) the way `parseJsonDefensively` is for the product; conventions' own parser stays strict.
// ---------------------------------------------------------------------------------------------------------------------

export function extractJsonText(text: string): string {
  const noThink = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(noThink);
  return fenced ? fenced[1]! : noThink;
}

export function feihoaProposer(env: NodeJS.ProcessEnv = process.env): ConventionHypothesisProposer & { calls: number } {
  if (!env.FEIHOA_API_KEY) throw new Error("FEIHOA_API_KEY is not set (run under `doppler run --project knowhow --config dev --`)");
  const model = new FeihoaChatModel({
    apiKey: env.FEIHOA_API_KEY,
    baseUrl: env.FEIHOA_BASE_URL ?? "https://api.feihoa.com/v1",
    model: env.FEIHOA_MODEL ?? "Qwen3.8-27B-Uncensored",
    maxConcurrency: 1,
  });
  const proposer = {
    calls: 0,
    async propose(request: { prompt: string }) {
      proposer.calls++;
      const completion = await model.generateRaw(request.prompt, { maxTokens: 8000 });
      return { raw: extractJsonText(completion.text) };
    },
  };
  return proposer;
}

// ---------------------------------------------------------------------------------------------------------------------
// Step 0, the model-free feasibility spike: hand-written hypotheses for six of architecture.md's rules, run through the same
// evaluator and gates. Names are vocabulary names of the checkout (roles of `packages/*/src/<role>`, workspace packages).
// ---------------------------------------------------------------------------------------------------------------------

export interface SpikeCase {
  rule: number;
  note: string;
  hypothesis: Hypothesis;
}
const files = (role: string, predicate: Hypothesis["predicate"], polarity: Hypothesis["polarity"], narrowRole?: string): Hypothesis => ({ scope: { kind: "files-in-role", role, ...(narrowRole ? { narrowRole } : {}) }, predicate, polarity });
const classes = (role: string, predicate: Hypothesis["predicate"], polarity: Hypothesis["polarity"]): Hypothesis => ({ scope: { kind: "classes-in-role", role }, predicate, polarity });

export const SPIKE_CASES: readonly SpikeCase[] = [
  { rule: 3, note: "adapters import the domain of their own package (ports are owned by the domain)", hypothesis: files("adapters", { op: "imports-any-of", targets: [{ t: "role", name: "domain" }] }, "holds") },
  { rule: 3, note: "adapter classes implement an interface of their own package", hypothesis: classes("adapters", { op: "implements-interface-from", from: "same-package" }, "holds") },
  { rule: 3, note: "domain interfaces are imported by adapters", hypothesis: { scope: { kind: "files-in-role", role: "domain" }, predicate: { op: "is-imported-by-role", role: "adapters" }, polarity: "holds" } },
  { rule: 4, note: "domain files import no third-party module", hypothesis: files("domain", { op: "imports-external" }, "lacks") },
  { rule: 4, note: "domain files import only their own domain and workspace packages", hypothesis: files("domain", { op: "imports-only", targets: [{ t: "role", name: "domain" }] }, "holds") },
  { rule: 8, note: "adapter classes extend no base type from another package", hypothesis: classes("adapters", { op: "extends-type-from", from: "other-package" }, "lacks") },
  { rule: 8, note: "domain classes extend no base type from a third-party module", hypothesis: classes("domain", { op: "extends-type-from", from: "external" }, "lacks") },
  { rule: 1, note: "package-root files only re-export (a narrow public entry)", hypothesis: files(".", { op: "exports-only", kind: "reexport" }, "holds") },
  { rule: 1, note: "package-root files declare no class", hypothesis: files(".", { op: "declares-symbol-kind", kind: "class" }, "lacks") },
  { rule: 5, note: "app files do not import the adapters of their package (wiring happens at the edge)", hypothesis: files("app", { op: "imports-any-of", targets: [{ t: "role", name: "adapters" }] }, "lacks") },
  { rule: 5, note: "domain files do not import the adapters of their package", hypothesis: files("domain", { op: "imports-any-of", targets: [{ t: "role", name: "adapters" }] }, "lacks") },
  { rule: 10, note: "domain DTO files declare no class", hypothesis: { scope: { kind: "files-matching-stem-suffix", stem: "dtos" }, predicate: { op: "declares-symbol-kind", kind: "class" }, polarity: "lacks" } },
  { rule: 10, note: "domain files export only interfaces and types ... as interfaces", hypothesis: files("domain", { op: "exports-only", kind: "interface" }, "holds") },
];

export interface SpikeRow {
  rule: number;
  note: string;
  sentence: string;
  n: number;
  m: number;
  lift: number | null;
  status: string;
}
export interface SpikeReport {
  rows: SpikeRow[];
  /** Distinct rules among the six named by the gate (1, 3, 4, 5, 8, 10) with at least one hypothesis that passes every gate. */
  rulesKept: number[];
  /** Distinct rules with at least one hypothesis whose scope has M >= 5 decidable units (a real N of M, whatever the gates say). */
  rulesMeasurable: number[];
}

export function runSpike(corpus: HypothesisCorpus, packages: number, arm0: Subject["bundle"]["measured"] = []): SpikeReport {
  const measured = SPIKE_CASES.map((c) => ({ c, m: measureHypothesis(c.hypothesis, corpus, { packages }) }));
  const final = new Map(selectHypothesisClaims(measured.map((x) => x.m), arm0).map((m) => [m.hash, m] as const));
  const rows = measured.map(({ c, m }) => {
    const f = final.get(m.hash)!;
    return { rule: c.rule, note: c.note, sentence: describeHypothesis(c.hypothesis), n: m.n, m: m.m, lift: m.lift, status: f.status === "kept" ? "kept" : (f.reason ?? "rejected") };
  });
  const rules = (pick: (r: SpikeRow) => boolean): number[] => [...new Set(rows.filter(pick).map((r) => r.rule))].sort((a, b) => a - b);
  return { rows, rulesKept: rules((r) => r.status === "kept"), rulesMeasurable: rules((r) => r.m >= MIN_HYPOTHESIS_UNITS) };
}

/**
 * Model-free upper bound: every single hypothesis the vocabulary can express over the sheet (each role and name suffix x each import
 * target, base-type origin, symbol kind and importer role x both polarities), run through the same gates. It says how many hypotheses
 * could survive at all, and why the rest do not; it is evidence about the DSL and gates, never a result for the bar.
 */
export function enumerateHypotheses(corpus: HypothesisCorpus, measuredItems: Subject["bundle"]["measured"], packages: number): { enumerated: number; reasons: Record<string, number>; kept: MeasuredHypothesis[] } {
  const sheet = buildHypothesisSheet(corpus, measuredItems);
  const scopes: HypothesisScope[] = [
    ...sheet.roles.flatMap((r) => (["files-in-role", "classes-in-role", "interfaces-in-role"] as const).map((kind): HypothesisScope => ({ kind, role: r.name }))),
    ...sheet.stems.map((t): HypothesisScope => ({ kind: "files-matching-stem-suffix", stem: t.name })),
  ];
  const targets = (type: "external" | "package" | "role", list: { name: string }[]): HypothesisPredicate[] => list.map((e) => ({ op: "imports-any-of", targets: [{ t: type, name: e.name }] }));
  const predicates: HypothesisPredicate[] = [
    ...targets("external", sheet.externals),
    ...targets("role", sheet.roles),
    ...targets("package", sheet.packages),
    { op: "imports-external" },
    ...PROVENANCES.flatMap((from): HypothesisPredicate[] => [{ op: "extends-type-from", from }, { op: "implements-interface-from", from }]),
    ...SYMBOL_KINDS.flatMap((kind): HypothesisPredicate[] => [{ op: "declares-symbol-kind", kind }, { op: "exports-only", kind }]),
    ...sheet.roles.map((r): HypothesisPredicate => ({ op: "is-imported-by-role", role: r.name })),
  ];
  const all = scopes.flatMap((scope) => predicates.flatMap((predicate) => (["holds", "lacks"] as const).map((polarity): Hypothesis => ({ scope, predicate, polarity }))));
  const final = selectHypothesisClaims(all.map((h) => measureHypothesis(h, corpus, { packages })), measuredItems);
  const reasons: Record<string, number> = {};
  for (const m of final) reasons[m.reason ?? m.status] = (reasons[m.reason ?? m.status] ?? 0) + 1;
  return { enumerated: all.length, reasons, kept: final.filter((m) => m.status === "kept") };
}

// ---------------------------------------------------------------------------------------------------------------------
// The rubric v3 addendum: the parts that restate code (templates, constants, prompts, schema) are GENERATED from the code, so the
// frozen file cannot disagree with it, and `conventions-hypothesis-experiment.test.ts` fails if either side drifts.
// ---------------------------------------------------------------------------------------------------------------------

const SAMPLE_SHEET: HypothesisSheet = {
  roles: [
    { name: "domain", files: 40, kinds: { class: 10, interface: 30, type: 5, function: 8, value: 3, reexport: 1 } },
    { name: "adapters", files: 60, kinds: { class: 55, interface: 4, type: 2, function: 6, value: 9, reexport: 0 } },
  ],
  packages: [{ name: "@scope/orders", files: 30 }, { name: "@scope/billing", files: 25 }],
  externals: [{ name: "pg", files: 20 }, { name: "express", files: 7 }],
  kinds: ["class", "interface", "type", "function", "value", "reexport"],
  stems: [{ name: "store", files: 12 }],
  siblings: [{ name: "test", files: 80 }],
  measured: [{ id: "package:has-tests", n: 5, m: 6 }],
  droppedNames: 0,
};

const SAMPLE_HYPOTHESES: Hypothesis[] = [
  { scope: { kind: "files-in-role", role: "adapters" }, predicate: { op: "imports-any-of", targets: [{ t: "external", name: "pg" }, { t: "package", name: "@scope/orders" }, { t: "role", name: "domain" }] }, polarity: "holds" },
  { scope: { kind: "files-in-role", role: "domain" }, predicate: { op: "imports-any-of", targets: [{ t: "external", name: "pg" }] }, polarity: "lacks" },
  { scope: { kind: "files-in-role", role: "adapters", narrowRole: "domain" }, predicate: { op: "imports-only", targets: [{ t: "external", name: "pg" }, { t: "role", name: "domain" }] }, polarity: "holds" },
  { scope: { kind: "files-in-role", role: "adapters" }, predicate: { op: "imports-external" }, polarity: "holds" },
  { scope: { kind: "classes-in-role", role: "adapters" }, predicate: { op: "extends-type-from", from: "other-package" }, polarity: "lacks" },
  { scope: { kind: "classes-in-role", role: "adapters" }, predicate: { op: "implements-interface-from", from: "same-package" }, polarity: "holds" },
  { scope: { kind: "files-in-role", role: "domain" }, predicate: { op: "declares-symbol-kind", kind: "class" }, polarity: "lacks" },
  { scope: { kind: "files-in-role", role: "domain" }, predicate: { op: "exports-only", kind: "interface" }, polarity: "holds" },
  { scope: { kind: "files-matching-stem-suffix", stem: "store" }, predicate: { op: "has-sibling-file", suffix: "test" }, polarity: "holds" },
  { scope: { kind: "interfaces-in-role", role: "domain" }, predicate: { op: "is-imported-by-role", role: "adapters" }, polarity: "holds" },
  { scope: { kind: "files-in-role", role: "domain" }, predicate: { op: "is-imported-only-from", roles: ["adapters", "domain"] }, polarity: "holds" },
  { scope: { kind: "packages", narrowRole: "domain" }, predicate: { op: "imports-external" }, polarity: "lacks" },
  { scope: { kind: "packages", narrowRole: "domain" }, predicate: { op: "imports-only", targets: [{ t: "external", name: "pg" }] }, polarity: "holds" },
];

/** Everything the frozen addendum restates from code. Deterministic. */
export function generatedAddendumSections(): string {
  const prompts = PROMPT_VARIANTS.flatMap((v) => ([1, 2] as const).map((r) => `### Prompt variant ${v}, round ${r} (template sha256 ${promptTemplateHash(v, r)})\n\n\`\`\`text\n${promptTemplate(v, r)}\`\`\``)).join("\n\n");
  const templates = SAMPLE_HYPOTHESES.map((h) => `- (${h.polarity}) ${describeHypothesis(h)}`).join("\n");
  return [
    "## W2. Fixed sentence templates (generated from `hypothesis-claims.ts`)",
    "",
    "A published hypothesis claim is `<All|Most> <sentence> (K of M).` K counts the units that satisfy the SENTENCE (the predicate for `holds`, its complement for `lacks`), M the decidable units of the scope. Only `All` and `Most` exist (share 100 percent, or at least 70 percent and below 100). The sentences below are the fixed templates, shown with sample names; every name in a real sentence is a vocabulary-sheet name.",
    "",
    templates,
    "",
    "## W3. Gates and constants (generated)",
    "",
    `Order: (a) vacuity (\`suppressVacuousItems\`: M < 3, N = 0 or N = M with M < 5, few packages) and the floor M >= ${MIN_HYPOTHESIS_UNITS}; (b) contrast: |scope share - rest-of-units share| >= ${MIN_LIFT}, where "rest" is every decidable unit of the same kind outside the scope; (c) null-target: the predicate is true for at least ${MIN_TARGET_OCCURRENCES} units in the whole repository; (d) subsumption: same N, M and exception set as an ARM-0 item or a higher-ranked hypothesis; (e) discoverability: \`has-sibling-file\` is name-or-path-only and is not published in ARM-1. At most ${MAX_HYPOTHESIS_CLAIMS} hypothesis claims, ranked by contrast times ln(M), ties by hash. Gate (b) cannot be computed for the fixed ARM-0 extractors and passes vacuously for them.`,
    "",
    "## W4. Sheet format and prompts (generated)",
    "",
    "The model receives one prompt: fixed instruction text (below) and one delimited data block. Sample data block (names invented):",
    "",
    "```text",
    renderSheet(SAMPLE_SHEET),
    "```",
    "",
    prompts,
    "",
    "Response schema, call budget and the strict parser: see the `FORMAT` text inside each prompt and `hypothesis-parse.ts`. Per repo: 2 variants x 2 sample runs (seeded shuffle of the sheet's lists, seeds 1 and 2) x 2 rounds = 8 calls, strictly one at a time.",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------------

interface Args {
  cmd: string;
  flags: Map<string, string[]>;
}
function parseArgs(argv: string[]): Args {
  const [cmd = "", ...rest] = argv;
  const flags = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const next = rest[i + 1];
    const value = next !== undefined && !next.startsWith("--") ? (i++, next) : "true";
    flags.set(a.slice(2), [...(flags.get(a.slice(2)) ?? []), value]);
  }
  return { cmd, flags };
}
const one = (a: Args, k: string): string => {
  const v = a.flags.get(k)?.[0];
  if (v === undefined) throw new Error(`--${k} is required`);
  return v;
};
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

export interface RunRecord {
  repo: string;
  variant: PromptVariant;
  seed: number;
  promptHashes: string[];
  calls: number;
  failure?: string;
  invalid: { round: number; index: number; reason: string }[];
  measured: { hash: string; sentence: string; n: number; m: number; lift: number | null; status: string; reason?: string }[];
  arm1Claims: { id: string; text: string; quantifier: string; numerator: number; denominator: number; examples: string[]; exampleKind: string; nonDiscoverable: boolean; origin: "hypothesis" | "arm0" }[];
  droppedArm0: string[];
  transcript: { round: number; prompt: string; raw: unknown }[];
}

export function toRunRecord(subject: Subject, variant: PromptVariant, seed: number, mined: Awaited<ReturnType<MineHypotheses["execute"]>>): RunRecord {
  const arm1 = composeArm1Claims(mined.selected, subject.arm0Claims);
  const hypIds = new Set(mined.selected.map((m) => m.claim!.id));
  return {
    repo: subject.name,
    variant,
    seed,
    promptHashes: mined.transcript.map((t) => sha(t.prompt)),
    calls: mined.calls,
    ...(mined.failure ? { failure: mined.failure } : {}),
    invalid: mined.invalid,
    measured: mined.measured.map((m: MeasuredHypothesis) => ({ hash: m.hash, sentence: describeHypothesis(m.hypothesis), n: m.n, m: m.m, lift: m.lift, status: m.status, ...(m.reason ? { reason: m.reason } : {}) })),
    arm1Claims: arm1.claims.map((c) => ({ id: c.id, text: c.text, quantifier: c.quantifier, numerator: c.numerator, denominator: c.denominator, examples: c.examples, exampleKind: c.exampleKind, nonDiscoverable: c.nonDiscoverable, origin: hypIds.has(c.id) ? "hypothesis" : "arm0" })),
    droppedArm0: arm1.droppedArm0,
    transcript: mined.transcript,
  };
}

async function main(argv: string[]): Promise<number> {
  const a = parseArgs(argv);
  const excludes = (a.flags.get("exclude") ?? []).map((r) => new RegExp(r));
  switch (a.cmd) {
    case "addendum": {
      const text = generatedAddendumSections();
      const out = a.flags.get("out")?.[0];
      if (out) writeFileSync(out, text);
      else process.stdout.write(text);
      return 0;
    }
    case "arm0": {
      const s = await loadSubject(one(a, "name"), one(a, "repo"), excludes);
      const out = one(a, "out");
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, `arm0-${s.name}.json`), JSON.stringify({ repo: s.name, stats: s.bundle.stats, packages: s.bundle.packageGraph.packages, claims: s.arm0Claims, measured: s.bundle.measured }, null, 1));
      console.log(JSON.stringify({ repo: s.name, arm0Claims: s.arm0Claims.length, corpusFiles: s.corpus.files.filter((f) => f.counts).length, packages: s.bundle.packageGraph.packages }));
      return 0;
    }
    case "spike": {
      const s = await loadSubject(one(a, "name"), one(a, "repo"), excludes);
      const report = runSpike(s.corpus, s.bundle.packageGraph.packages, s.bundle.measured);
      for (const r of report.rows) console.log(`rule ${String(r.rule).padStart(2)}  ${r.status.padEnd(26)} ${String(r.n).padStart(4)} of ${String(r.m).padEnd(4)} lift ${r.lift === null ? "  n/a" : r.lift.toFixed(2)}  ${r.sentence}`);
      console.log(JSON.stringify({ repo: s.name, rulesKept: report.rulesKept, rulesMeasurable: report.rulesMeasurable }));
      return 0;
    }
    case "enumerate": {
      const s = await loadSubject(one(a, "name"), one(a, "repo"), excludes);
      const r = enumerateHypotheses(s.corpus, s.bundle.measured, s.bundle.packageGraph.packages);
      for (const m of r.kept) console.log(`${m.k} of ${m.m} lift ${m.lift?.toFixed(2)} ${m.claim!.text}`);
      console.log(JSON.stringify({ repo: s.name, enumerated: r.enumerated, reasons: r.reasons }));
      return 0;
    }
    case "run": {
      if (!a.flags.has("yes-call-the-model")) throw new Error("`run` calls the model; pass --yes-call-the-model");
      const variant = one(a, "variant") as PromptVariant;
      if (!PROMPT_VARIANTS.includes(variant)) throw new Error("--variant must be A or B");
      const seed = Number(one(a, "seed"));
      if (!Number.isInteger(seed)) throw new Error("--seed must be an integer");
      const s = await loadSubject(one(a, "name"), one(a, "repo"), excludes);
      const proposer = feihoaProposer();
      const mined = await new MineHypotheses({ proposer, log: SILENT, callTimeoutMs: Math.max(DEFAULT_CALL_TIMEOUT_MS, 15 * 60_000) }).execute({ tenantId: "offline", corpus: s.corpus, arm0Items: s.bundle.measured, packages: s.bundle.packageGraph.packages, variant, seed });
      const record = toRunRecord(s, variant, seed, mined);
      const out = one(a, "out");
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, `run-${s.name}-${variant}-s${seed}.json`), JSON.stringify(record, null, 1));
      console.log(JSON.stringify({ repo: s.name, variant, seed, calls: record.calls, failure: record.failure ?? null, invalid: record.invalid.length, measured: record.measured.length, kept: record.arm1Claims.filter((c) => c.origin === "hypothesis").length, arm1Claims: record.arm1Claims.length }));
      return record.failure ? 2 : 0;
    }
    default:
      console.error("usage: arm0|spike|enumerate|addendum|run (see the header of this file)");
      return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e)); // messages here never carry the API key or file content
      process.exit(1);
    },
  );
}
