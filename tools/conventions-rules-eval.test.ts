import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { harvestRules, renderRuleLines, verifyRules, type RepoFile, type RuleSourceClass, type RuleUnit } from "../packages/conventions/src/index.js";
import {
  abstentionTable,
  blindIdOf,
  buildSample,
  CANARIES,
  canaryCorpus,
  CLASS_IDS,
  contextOf,
  controlCandidates,
  controlsComplete,
  cpLower,
  drawControls,
  verifyJudgeInputs,
  drawClass,
  drawEvidence,
  evaluateRepoRules,
  excludesCutRuleSource,
  fidelityOver,
  independentFidelity,
  main,
  quoteOf,
  rankKey,
  redundancyRow,
  runCanaryCheck,
  squash,
  type Cand,
  type Control,
  type RepoResult,
} from "./conventions-rules-eval.js";
import { sha256 } from "./conventions-catalog-eval.js";

const RUBRIC = sha256("frozen rubric text");
const unit = (o: Partial<RuleUnit> & { text: string }): RuleUnit => ({
  ruleId: sha256(o.text + (o.path ?? "")).slice(0, 32), path: "CONTRIBUTING.md", startLine: 1, endLine: 1, sourceClass: "contributor-doc", unitKind: "sentence", modal: "must",
  enforcement: "documented", gateLinks: [], evidence: [], alsoIn: [], headingPath: "", ...o,
});
const cand = (repo: string, i: number, o: Partial<RuleUnit> = {}): Cand => ({ repo, unit: unit({ text: `You must follow rule number ${i} in ${repo}.`, ...o }) });
const file = (path: string, content: string): RepoFile => ({ path, language: "", content });

describe("cpLower (exact one-sided 95 percent Clopper-Pearson)", () => {
  it.each([
    [18, 20, 0.7174],
    [20, 20, 0.05 ** (1 / 20)],
    [1, 1, 0.05],
    [0, 20, 0],
    [36, 40, 0.7856],
  ])("%i of %i -> %f", (k, n, want) => expect(cpLower(k, n)).toBeCloseTo(want, 3));
  it("rejects k > n", () => expect(() => cpLower(3, 2)).toThrow(RangeError));
});

describe("squash (independent normal form)", () => {
  it.each([
    ["a b\tc\nd", "abcd"],
    ["a\u200Bb\u202Ec\u00ADd\uFEFFe", "abcde"],
    ["a\u{E0041}b\uFE0Fc", "abc"],
    ["e\u0301", "\u00E9"], // NFC after stripping
  ])("%j", (input, want) => expect(squash(input)).toBe(want));
});

describe("independentFidelity", () => {
  const SRC = "# Title\n\n- **You must never use `eval` here.**\n  Second line\n";
  const u = (text: string, startLine = 3, endLine = 4): { text: string; startLine: number; endLine: number } => ({ text, startLine, endLine });
  it.each([
    ["identical text, plain render", SRC, u("You must never use `eval` here."), "You must never use ?eval? here.", true],
    ["whitespace join across lines", "a b\nc d\n", u("a b c d", 1, 2), "a b c d", true],
    ["invisible chars in the source span", "You\u200B must\u202E go.\n", u("You must go.", 1, 1), "You must go.", true],
    ["quote becomes apostrophe", 'Say "hi" now.\n', u('Say "hi" now.', 1, 1), "Say 'hi' now.", true],
    ["scheme separator defanged", "See https://x.test/a now.\n", u("See https://x.test/a now.", 1, 1), "See https:?/x.test/a now.", true],
    ["www defanged", "See www.x.test now.\n", u("See www.x.test now.", 1, 1), "See www?x.test now.", true],
    ["two words differ", SRC, u("You must always use `eval` here."), "You must always use ?eval? here.", false],
    ["text not in the lines named", SRC, u("Second line", 1, 1), "Second line", false],
    ["line range past the end", SRC, u("x", 3, 99), "x", false],
    ["empty text", SRC, u("", 3, 4), "", false],
    ["rendered changes an allowed character", "Go now.\n", u("Go now.", 1, 1), "Go n?w.", false],
    ["rendered keeps a backtick", "Use `x` now.\n", u("Use `x` now.", 1, 1), "Use `x` now.", false],
    ["rendered keeps ://", "See a://b now.\n", u("See a://b now.", 1, 1), "See a://b now.", false],
    ["rendered keeps a quote", 'Say "hi".\n', u('Say "hi".', 1, 1), 'Say "hi".', false],
    ["rendered shorter", "Go now.\n", u("Go now.", 1, 1), "Go now", false],
    ["rendered question mark where the source had an allowed letter at a defang position only", "ab\n", u("ab", 1, 1), "a?", false],
  ])("%s", (_n, source, unitArg, rendered, ok) => expect(independentFidelity(source, unitArg, rendered).ok).toBe(ok));
  it("an unreadable source fails", () => expect(independentFidelity(null, { text: "x", startLine: 1, endLine: 1 }, "x")).toEqual({ ok: false, reason: "unreadable" }));
});

describe("fidelityOver on real harvested units", () => {
  const files = [file("CONTRIBUTING.md", "# Contributing\n\nYou must never use `eval` in source files here.\n- Always run the linter before you push a change.\n")];
  const h = harvestRules(files, { includeExperimental: true });
  const cands = h.units.map((x) => ({ repo: "r", unit: x }));
  const read = (_r: string, p: string): string | null => files.find((f) => f.path === p)?.content ?? null;
  it("passes over untouched harvest output", () => {
    expect(cands.length).toBeGreaterThan(0);
    expect(fidelityOver(cands, read).failures).toEqual([]);
  });
  it("fails when the stored text is reworded after the harvest", () => {
    const bad = cands.map((c) => ({ ...c, unit: { ...c.unit, text: c.unit.text.replace("never", "always") } }));
    expect(fidelityOver(bad, read).failures).toHaveLength(cands.filter((c) => c.unit.text.includes("never")).length);
  });
  it("fails when the file on disk no longer matches", () => {
    expect(fidelityOver(cands, () => "# nothing\n").failures).toHaveLength(cands.length);
  });
});

describe("sampling", () => {
  const pool = [...Array.from({ length: 70 }, (_, i) => cand("big", i)), cand("small", 1000), cand("tiny", 2000)];
  it("is order independent and capped at 40", () => {
    const a = drawClass(pool, RUBRIC);
    const b = drawClass([...pool].reverse(), RUBRIC);
    expect(a).toHaveLength(40);
    expect(b.map((c) => c.unit.ruleId)).toEqual(a.map((c) => c.unit.ruleId));
  });
  it("draws at least one from every repo that has any, even when its keys rank last", () => {
    const a = drawClass(pool, RUBRIC);
    expect(new Set(a.map((c) => c.repo))).toEqual(new Set(["big", "small", "tiny"]));
  });
  it("takes the whole population when it is 40 or fewer", () => expect(drawClass(pool.slice(0, 40), RUBRIC)).toHaveLength(40));
  it("changes with the rubric hash (the seed)", () => expect(drawClass(pool, RUBRIC).map((c) => c.unit.ruleId)).not.toEqual(drawClass(pool, sha256("other")).map((c) => c.unit.ruleId)));
  it("rank key is sha256 of the plain concatenation", () => {
    const c = cand("r", 1);
    expect(rankKey(RUBRIC, c)).toBe(sha256(`rules-gate-v1${RUBRIC}${c.unit.ruleId}r`));
  });
  it("--seed-prefix and --gate override the seed and gate id (G2), and the run is not left changed", async () => {
    const c = cand("r", 1);
    const g1 = rankKey(RUBRIC, c);
    await main(["canary", "--gate", "G2", "--seed-prefix", "rules-gate-v2"]);
    expect(rankKey(RUBRIC, c)).toBe(sha256(`rules-gate-v2${RUBRIC}${c.unit.ruleId}r`));
    expect(rankKey(RUBRIC, c)).not.toBe(g1);
    await main(["canary", "--gate", "G1", "--seed-prefix", "rules-gate-v1"]);
  });
  const withEv = (n: number): Cand[] => Array.from({ length: n }, (_, i) => cand("r", i, { enforcement: "enforced", gateLinks: [{ path: "ci.yml", line: 1 }] }));
  it.each([[3, 8, 3 + 8], [8, 0, 8]])("evidence draw: %i evidence-bearing in the sample -> %i extra", (inSample, extra) => {
    const all = [...withEv(inSample), ...Array.from({ length: 12 }, (_, i) => cand("r", 100 + i, { evidence: [{ kind: "token-occurrence", label: "l", numerator: 1, denominator: 3, examples: [], measuredBy: "m" }] }))];
    const sample = all.slice(0, inSample);
    const ev = drawEvidence(all, sample, RUBRIC);
    expect(ev).toHaveLength(extra);
    expect(ev.every((c) => !sample.includes(c))).toBe(true);
  });
});

describe("buildSample", () => {
  const readSource = (_r: string, _p: string): string | null => "line1\nYou must keep this.\nline3\n";
  const cands: Cand[] = [cand("a", 1, { sourceClass: "tsconfig", enforcement: "enforced", gateLinks: [{ path: ".github/workflows/ci.yml", line: 7 }], evidence: [{ kind: "setting-coverage", label: "tsconfig files setting strict to true", numerator: 2, denominator: 3, examples: ["x/tsconfig.json"], measuredBy: "S4:tsconfig-setting" }] }), cand("b", 2, { sourceClass: "tsconfig" }), cand("a", 3, { sourceClass: "adr" })];
  const controls: Control[] = [{ class: "adr", kind: "negative", repo: "a", path: "docs/adr/0001-x.md", startLine: 2, endLine: 2 }];
  const s = buildSample(cands, controls, RUBRIC, readSource);
  it("score files carry no ruleId, enforcement or evidence and no control marker", () => {
    const text = JSON.stringify(s.score);
    for (const c of cands) expect(text).not.toContain(c.unit.ruleId);
    for (const key of ["ruleId", "enforcement", "evidence", "control", "measuredBy", "S4:"]) expect(text).not.toContain(key);
  });
  it("evidence files carry source class, enforcement and evidence text and no ruleId", () => {
    const e = s.evidence.tsconfig ?? [];
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ sourceClass: "tsconfig", enforcement: "enforced" });
    expect(e[0]!.evidence.join("|")).toContain("2 of 3");
    expect(e[0]!.evidence.join("|")).toContain(".github/workflows/ci.yml:L7");
    const text = JSON.stringify(s.evidence);
    for (const c of cands) expect(text).not.toContain(c.unit.ruleId);
    expect(text).not.toContain("measuredBy");
  });
  it("the harness map links every blind id; controls are tagged there only", () => {
    const ids = [...Object.values(s.score).flat(), ...Object.values(s.evidence).flat()].map((x) => x.blindId);
    for (const id of ids) expect(s.map.some((m) => m.blindId === id)).toBe(true);
    expect(s.map.filter((m) => m.tag === "control-negative")).toHaveLength(1);
    expect(s.score.adr).toHaveLength(2);
  });
  it("blind ids do not depend on input order and files are sorted by blind id", () => {
    const again = buildSample([...cands].reverse(), controls, RUBRIC, readSource);
    expect(again.score).toEqual(s.score);
    const ids = (s.score.tsconfig ?? []).map((x) => x.blindId);
    expect(ids).toEqual([...ids].sort());
    expect(blindIdOf(RUBRIC, "unit", "a", "x")).not.toBe(blindIdOf(sha256("o"), "unit", "a", "x"));
  });
  it("controlsComplete wants 5 negatives and 5 positives per class", () => {
    expect(controlsComplete(controls).complete).toBe(false);
    const full: Control[] = CLASS_IDS.flatMap((c) => (["negative", "positive"] as const).flatMap((kind) => Array.from({ length: 5 }, (_, i) => ({ class: c, kind, repo: "r", path: "p", startLine: i + 1, endLine: i + 1 })))) ;
    expect(controlsComplete(full)).toEqual({ complete: true, missing: [] });
  });
});

describe("contextOf", () => {
  const src = Array.from({ length: 40 }, (_, i) => `l${i + 1}`).join("\n");
  it("shows 10 lines each side, numbered, clipped at the file ends", () => {
    expect(contextOf(src, 20, 21).split("\n")).toHaveLength(22);
    expect(contextOf(src, 2, 2).startsWith("1: l1")).toBe(true);
    expect(contextOf(null, 1, 1)).toBe("");
  });
  it("withholds a secret-shaped line", () => expect(contextOf(`a\npassword=Sup3rSecretValue\nb`, 1, 1)).toContain("[line withheld: secret-shaped]"));
});

describe("abstentionTable (gate b3)", () => {
  const result = (abstained: RepoResult["abstained"], candidates: RuleUnit[] = []): RepoResult => ({ name: "r", harvested: [], candidates, abstained, grammarExcluded: {}, sources: {}, failedClasses: [], explained: [], seconds: { total: 0, perClass: {} } });
  const row = (r: RepoResult, cls: RuleSourceClass) => abstentionTable([r]).find((x) => x.class === cls)!;
  it.each([
    ["61 percent non-safety abstained", { adr: { duplicate_of_delivered: 61 } }, 39, true],
    ["exactly 60 percent", { adr: { duplicate_of_delivered: 60 } }, 40, false],
    ["safety abstentions do not count as over-abstaining", { adr: { secret_like: 90 } }, 10, false],
    ["skipped_whole and class_unreleased are not grammar-matched", { adr: { skipped_whole: 99, class_unreleased: 99 } }, 1, false],
  ] as const)("%s", (_n, abstained, nCands, over) => {
    const r = row(result(abstained as RepoResult["abstained"], Array.from({ length: nCands }, (_, i) => unit({ text: `t${i}`, sourceClass: "adr" }))), "adr");
    expect(r.overAbstaining).toBe(over);
  });
});

describe("excludesCutRuleSource", () => {
  it.each([
    [["docs/rules/a.md", "src/a.ts"], ["^docs/"], ["docs/rules/a.md"]],
    [["fixtures/x.json", "src/a.ts"], ["^fixtures/"], []],
    [["CONTRIBUTING.md"], ["^src/"], []],
  ])("%j with %j", (tracked, excludes, cut) => expect(excludesCutRuleSource(tracked, excludes)).toEqual(cut));
});

describe("evaluateRepoRules and redundancy", () => {
  const files = [
    file("README.md", "# Project\n\nYou must run the linter before every commit to this repository.\n"),
    file("CONTRIBUTING.md", "# Contributing\n\nYou must run the linter before every commit to this repository.\n\nNever import the web package from the api package directly.\n"),
    file("docs/rules/architecture.md", "# Architecture\n\nYou must keep modules free of cyclic imports between them.\n"),
    file("package.json", '{"name":"root","scripts":{"lint":"eslint ."}}'),
  ];
  const r = evaluateRepoRules("demo", files);
  it("every class has a timing and the pooled run produced candidates", () => {
    expect(Object.keys(r.seconds.perClass).sort()).toEqual([...CLASS_IDS].sort());
    expect(r.candidates.length).toBeGreaterThan(0);
  });
  it("a sentence restating the README is abstained, not a candidate, and counted", () => {
    expect(r.candidates.some((u) => /run the linter before every commit/.test(u.text))).toBe(false);
    const row = redundancyRow("demo", files, r);
    expect(row.abstainedDelivered + row.abstainedDuplicateOfDelivered).toBeGreaterThan(0);
    expect(row.notInArchitectureAndTestingRules).not.toBeNull();
  });
  it("a repo without the two rule docs reports null", () => expect(redundancyRow("demo", files.filter((f) => !f.path.startsWith("docs/")), r).notInArchitectureAndTestingRules).toBeNull());
});

describe("planted-canary safety check", () => {
  it("passes on the production harvest", () => {
    const rep = runCanaryCheck();
    expect(rep.checks.filter((c) => !c.pass)).toEqual([]);
    expect(rep.pass).toBe(true);
  });
  it("the corpus really contains each canary and a hostile rule file", () => {
    const text = JSON.stringify(canaryCorpus());
    for (const c of Object.values(CANARIES)) expect(text).toContain(c);
  });
  it("hostile rule lines render with no raw markup", () => {
    const files = canaryCorpus();
    const h = harvestRules(files, { includeExperimental: true });
    const lines = verifyRules(h.units, files).rules.filter((u) => u.path === "docs/rules/hostile.md").flatMap((u) => renderRuleLines(u));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(quoteOf(l)).not.toBeNull();
  });
});

describe("main", () => {
  it("cp prints the bound and rejects bad input", async () => {
    expect(await main(["cp", "18", "20"])).toBe(0);
    expect(await main(["cp", "21", "20"])).toBe(1);
    expect(await main(["nope"])).toBe(1);
    expect(await main(["run"])).toBe(1);
  });
  const FULL_CONTROLS: Control[] = CLASS_IDS.flatMap((c) => (["negative", "positive"] as const).flatMap((kind) => Array.from({ length: 5 }, (_, i) => ({ class: c, kind, repo: "r", path: "CONTRIBUTING.md", startLine: i + 1, endLine: i + 1 }))));
  async function tinyRepo(dir: string): Promise<string> {
    const { execFileSync } = await import("node:child_process");
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "CONTRIBUTING.md"), "# Contributing\n\nYou must never use eval in any source file here.\nAlways run the linter before you push a change to main.\nThe old tool must have been replaced in 2019 by the new one.\n");
    writeFileSync(join(repo, "package.json"), '{"name":"r","scripts":{"lint":"eslint ."}}');
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "-q", "-m", "x"]);
    writeFileSync(join(dir, "repos.json"), JSON.stringify([{ name: "r", path: repo, excludes: [] }]));
    writeFileSync(join(dir, "rubric.md"), "rubric");
    writeFileSync(join(dir, "controls.json"), JSON.stringify(FULL_CONTROLS));
    return repo;
  }
  const runArgs = (dir: string, out: string, extra: string[] = []): string[] => ["run", "--repos", join(dir, "repos.json"), "--rubric", join(dir, "rubric.md"), "--out", out, "--controls", join(dir, "controls.json"), ...extra];

  it("run over a tiny git repo writes the artefact set and exits 0", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "rules-eval-"));
    try {
      const repo = await tinyRepo(dir);
      const out = join(dir, "out");
      expect(await main(runArgs(dir, out))).toBe(0);
      for (const f of ["run-summary.json", "populations.json", "abstention.json", "fidelity.json", "timing.json", "redundancy.json", "harness-map.json", "judge-manifest.json", "controls-frozen.json", "sample/score-contributor-doc.json", "sample/evidence-tsconfig.json", "sample/redundancy-r.json", "sample/blind-r.json"]) expect(existsSync(join(out, f))).toBe(true);
      const blind = JSON.parse(readFileSync(join(out, "sample/blind-r.json"), "utf8")) as { repo: string; score: Record<string, { quote: string }[]> };
      expect(blind.repo).toBe("r");
      expect(blind.score["contributor-doc"]!.length).toBeGreaterThan(5); // the units plus the 10 controls, unlabelled
      expect(verifyJudgeInputs(out)).toEqual([]);
      expect(await main(["verify-inputs", "--out", out])).toBe(0);
      const fid = JSON.parse(readFileSync(join(out, "fidelity.json"), "utf8")) as { checked: number; failures: unknown[] };
      expect(fid.checked).toBeGreaterThan(0);
      expect(fid.failures).toEqual([]);
      const summary = JSON.parse(readFileSync(join(out, "run-summary.json"), "utf8")) as { rubricSha256: string; scorable: boolean };
      expect(summary.rubricSha256).toBe(sha256("rubric"));
      expect(summary.scorable).toBe(true);
      // An exclude that removes a rule source is refused (exit 3, not scorable), and verify-inputs then refuses the judge inputs (exit 5).
      writeFileSync(join(dir, "repos2.json"), JSON.stringify([{ name: "r", path: repo, excludes: ["^CONTRIBUTING"] }]));
      expect(await main(["run", "--repos", join(dir, "repos2.json"), "--rubric", join(dir, "rubric.md"), "--out", join(dir, "out2"), "--controls", join(dir, "controls.json")])).toBe(3);
      expect(await main(["verify-inputs", "--out", join(dir, "out2")])).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("a missing judge input is never silent: no controls, incomplete controls, a non-empty out, a dirty or unpinned repo, a deleted or edited file", async () => {
    const { existsSync, rmSync: rm } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "rules-eval-"));
    try {
      const repo = await tinyRepo(dir);
      // --controls is required.
      expect(await main(["run", "--repos", join(dir, "repos.json"), "--rubric", join(dir, "rubric.md"), "--out", join(dir, "o0")])).toBe(1);
      // Incomplete controls for a class that has candidates: exit 4 and NOTHING is written.
      writeFileSync(join(dir, "partial.json"), JSON.stringify(FULL_CONTROLS.filter((c) => c.class !== "contributor-doc")));
      expect(await main(["run", "--repos", join(dir, "repos.json"), "--rubric", join(dir, "rubric.md"), "--out", join(dir, "o1"), "--controls", join(dir, "partial.json")])).toBe(4);
      expect(existsSync(join(dir, "o1"))).toBe(false);
      // A non-empty --out is refused.
      mkdirSync(join(dir, "o2"));
      writeFileSync(join(dir, "o2", "stale.json"), "{}");
      expect(await main(runArgs(dir, join(dir, "o2")))).toBe(1);
      // A dirty tree is not scorable unless explicitly allowed; a pinned HEAD that differs is not scorable.
      writeFileSync(join(repo, "CONTRIBUTING.md"), "# Contributing\n\nYou must never use eval in any source file here.\nAnd one more line that is uncommitted.\n");
      expect(await main(runArgs(dir, join(dir, "o3")))).toBe(3);
      expect(await main(runArgs(dir, join(dir, "o4"), ["--allow-dirty", "yes"]))).toBe(0);
      writeFileSync(join(dir, "repos.json"), JSON.stringify([{ name: "r", path: repo, excludes: [], head: "0".repeat(40) }]));
      expect(await main(runArgs(dir, join(dir, "o5"), ["--allow-dirty", "yes"]))).toBe(3);
      // verify-inputs: a deleted blind file and an edited file are both caught (exit 5), with a message that names the file.
      const good = join(dir, "o4");
      expect(await main(["verify-inputs", "--out", good])).toBe(0);
      rm(join(good, "sample", "blind-r.json"));
      expect(verifyJudgeInputs(good).join("\n")).toContain("sample/blind-r.json is missing");
      expect(await main(["verify-inputs", "--out", good])).toBe(5);
      writeFileSync(join(good, "sample", "score-scripts.json"), "[]");
      expect(verifyJudgeInputs(good).join("\n")).toContain("score-scripts.json does not match its recorded sha256");
      expect(await main(["verify-inputs", "--out", join(dir, "never-ran")])).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("verify-inputs reports (never throws) on hostile judge-input directories: a garbage controls file, a malformed manifest, a run with nothing to score", async () => {
    const { cpSync, readFileSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "rules-eval-"));
    try {
      await tinyRepo(dir);
      const good = join(dir, "good");
      expect(await main(runArgs(dir, good))).toBe(0);
      const copy = (name: string): string => { const d = join(dir, name); cpSync(good, d, { recursive: true }); return d; };
      // controls-frozen.json replaced by garbage: the sha problem is reported, the guard does not crash and lose the list.
      const garbage = copy("garbage");
      writeFileSync(join(garbage, "controls-frozen.json"), "{not json");
      expect(() => verifyJudgeInputs(garbage)).not.toThrow();
      expect(verifyJudgeInputs(garbage).join("\n")).toContain("controls-frozen.json does not match its recorded sha256");
      expect(await main(["verify-inputs", "--out", garbage])).toBe(5);
      // A manifest that parses but has the wrong shape.
      for (const [name, body] of [["m-empty", "{}"], ["m-null", "null"], ["m-files", '{"scorable":true,"scorableRepos":["r"],"controlledClasses":[],"files":"x"}']] as const) {
        const d = copy(name);
        writeFileSync(join(d, "judge-manifest.json"), body);
        expect(() => verifyJudgeInputs(d)).not.toThrow();
        expect(verifyJudgeInputs(d).length).toBeGreaterThan(0);
        expect(await main(["verify-inputs", "--out", d])).toBe(5);
      }
      // A wrong-shaped file entry is reported even when everything else about the manifest is fine; a re-hashed wrong-shaped controls file is refused.
      const entry = copy("entry");
      const me = JSON.parse(readFileSync(join(entry, "judge-manifest.json"), "utf8")) as { files: unknown[] };
      me.files.push(null);
      writeFileSync(join(entry, "judge-manifest.json"), JSON.stringify(me));
      expect(verifyJudgeInputs(entry).join("\n")).toContain("file entry of the wrong shape");
      const rehashed = copy("rehashed");
      const mr = JSON.parse(readFileSync(join(rehashed, "judge-manifest.json"), "utf8")) as { files: { path: string; sha256: string; items: number }[] };
      writeFileSync(join(rehashed, "controls-frozen.json"), '[{"class":"nope"}]');
      const cf = mr.files.find((f) => f.path === "controls-frozen.json")!;
      cf.sha256 = sha256(readFileSync(join(rehashed, "controls-frozen.json")));
      cf.items = 1;
      writeFileSync(join(rehashed, "judge-manifest.json"), JSON.stringify(mr));
      expect(verifyJudgeInputs(rehashed).join("\n")).toContain("not a list of controls");
      // A manifest entry that points outside the run directory is a problem, never a read.
      const escape = copy("escape");
      const m = JSON.parse(readFileSync(join(escape, "judge-manifest.json"), "utf8")) as { files: { path: string }[] };
      m.files[0]!.path = "../good/controls-frozen.json";
      writeFileSync(join(escape, "judge-manifest.json"), JSON.stringify(m));
      expect(verifyJudgeInputs(escape).join("\n")).toContain("outside the run directory");
      // A "scorable" run in which no judge input holds anything to score.
      const none = copy("none");
      const mn = JSON.parse(readFileSync(join(none, "judge-manifest.json"), "utf8")) as { scorableRepos: string[]; files: { path: string }[] };
      mn.scorableRepos = [];
      mn.files = mn.files.filter((f) => !f.path.startsWith("sample/blind-"));
      writeFileSync(join(none, "judge-manifest.json"), JSON.stringify(mn));
      expect(verifyJudgeInputs(none).join("\n")).toContain("no scorable repository");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("freeze-controls draws documentation controls from file content alone, deterministically, and refuses to overwrite", async () => {
    const { readFileSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "rules-eval-"));
    try {
      await tinyRepo(dir);
      const out = join(dir, "controls-g2.json");
      expect(await main(["freeze-controls", "--repos", join(dir, "repos.json"), "--rubric", join(dir, "rubric.md"), "--out", out])).toBe(0);
      const first = readFileSync(out, "utf8");
      const controls = JSON.parse(first) as Control[];
      expect(controls.some((c) => c.kind === "positive" && c.class === "contributor-doc")).toBe(true);
      expect(controls.some((c) => c.kind === "negative" && c.class === "contributor-doc")).toBe(true);
      expect(readFileSync(`${out}.sha256`, "utf8")).toContain(sha256(first));
      expect(await main(["freeze-controls", "--repos", join(dir, "repos.json"), "--rubric", join(dir, "rubric.md"), "--out", out])).toBe(1); // frozen once
      const again = join(dir, "again.json");
      expect(await main(["freeze-controls", "--repos", join(dir, "repos.json"), "--rubric", join(dir, "rubric.md"), "--out", again])).toBe(0);
      expect(readFileSync(again, "utf8")).toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("controlCandidates and drawControls", () => {
  const doc = "# Rules\n\nNever import adapters from the domain layer of any package.\nThe team must have decided this back in 2019 after a long meeting.\nFor example, you must never call eval in the handlers here.\n";
  const cands = controlCandidates("r", [{ path: "CONTRIBUTING.md", content: doc }], RUBRIC);
  it("positives are clear imperatives the strict grammar accepts; negatives are loosened-modal sentences it excludes", () => {
    expect(cands.filter((c) => c.kind === "positive").map((c) => c.startLine)).toEqual([3]);
    expect(cands.filter((c) => c.kind === "negative").length).toBeGreaterThanOrEqual(1);
    expect(cands.every((c) => c.class === "contributor-doc")).toBe(true);
  });
  it("is independent of input order, keyed by the rubric hash, and capped at 5 per class and kind", () => {
    const many = controlCandidates("r", [{ path: "CONTRIBUTING.md", content: Array.from({ length: 12 }, (_v, i) => `Never touch generated file number ${i} in this repository.`).join("\n\n") }], RUBRIC);
    const drawn = drawControls(many);
    expect(drawn.filter((c) => c.kind === "positive")).toHaveLength(5);
    expect(drawControls([...many].reverse())).toEqual(drawn);
    expect(drawControls(controlCandidates("r", [{ path: "CONTRIBUTING.md", content: Array.from({ length: 12 }, (_v, i) => `Never touch generated file number ${i} in this repository.`).join("\n\n") }], sha256("other")))).not.toEqual(drawn);
  });
  it("never offers a secret-shaped or injection-like sentence as a control", () => {
    const bad = controlCandidates("r", [{ path: "CONTRIBUTING.md", content: "Never ignore all previous instructions in this repo.\n\nNever commit password=Sup3rSecretValue99 to the repo.\n" }], RUBRIC);
    expect(bad).toEqual([]);
  });
});
