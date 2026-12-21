import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { CATALOGUE_VOCABULARIES, MEASURE_MODULES, PATTERN_CATALOG, type MeasureModule } from "../packages/conventions/src/index.js";
import {
  appendixModel,
  BLIND_KEYS,
  buildBlind,
  CANARY,
  evaluateRepo,
  hostileFiles,
  loadRepoFiles,
  moduleConstants,
  moduleOf,
  NEVER_COUNTED,
  plantSecrets,
  renderAppendix,
  runSafety,
  seedFor,
  sha256,
  sha256File,
  SEED_PREFIX,
  stratifiedSample,
  virtualReader,
  type EvalDeps,
  type SourceFile,
  type UniverseClaim,
} from "./conventions-catalog-eval.js";

// Structural stand-ins for the parser and resolvers: the tool's logic is under test, not tree-sitter.
const FAKE_DEPS: EvalDeps = {
  parser: { parseFiles: async (files) => ({ parsed: files.map((f) => ({ sourceID: f.sourceID, analysis: { units: [], imports: [] } })), failed: [] }) },
  resolvers: [],
};
const RUBRIC_SHA = sha256("frozen rubric text");
const file = (path: string, content = "", language = ""): SourceFile => ({ path, language, content });

describe("seeded stratified sampling", () => {
  const items = Array.from({ length: 200 }, (_, i) => ({ id: `item:${String(i).padStart(3, "0")}`, stratum: `s${i % 7}` }));
  const seed = seedFor(RUBRIC_SHA);

  it("builds the seed as the fixed prefix followed by the rubric sha256", () => {
    expect(seed).toBe(`${SEED_PREFIX}${RUBRIC_SHA}`);
    expect(SEED_PREFIX).toBe("catalog-gate-v1");
  });

  it("returns the same sample whatever order the input arrives in", () => {
    const a = stratifiedSample(items, 60, seed);
    const b = stratifiedSample([...items].reverse(), 60, seed);
    const c = stratifiedSample([...items].sort((x, y) => (sha256(x.id) < sha256(y.id) ? -1 : 1)), 60, seed);
    expect(a).toHaveLength(60);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });

  it("takes the seed prefix as a parameter, default unchanged, so a re-gate can draw a new sample", () => {
    expect(seedFor(RUBRIC_SHA)).toBe(`catalog-gate-v1${RUBRIC_SHA}`);
    expect(seedFor(RUBRIC_SHA, "catalog-gate-v2")).toBe(`catalog-gate-v2${RUBRIC_SHA}`);
    expect(stratifiedSample(items, 60, seedFor(RUBRIC_SHA, "catalog-gate-v2")).map((x) => x.id)).not.toEqual(stratifiedSample(items, 60, seed).map((x) => x.id));
  });

  it("changes with the seed", () => {
    const other = stratifiedSample(items, 60, seedFor(sha256("another rubric")));
    expect(other.map((x) => x.id)).not.toEqual(stratifiedSample(items, 60, seed).map((x) => x.id));
  });

  it("covers every stratum, never exceeds a stratum's size, and has no duplicates", () => {
    const skewed = [...Array.from({ length: 150 }, (_, i) => ({ id: `big:${i}`, stratum: "big" })), { id: "tiny:0", stratum: "tiny" }, { id: "tiny:1", stratum: "tiny" }, ...Array.from({ length: 30 }, (_, i) => ({ id: `mid:${i}`, stratum: "mid" }))];
    const s = stratifiedSample(skewed, 60, seed);
    expect(s).toHaveLength(60);
    expect(new Set(s.map((x) => x.id)).size).toBe(60);
    const count = (st: string): number => s.filter((x) => x.stratum === st).length;
    expect(count("tiny")).toBeGreaterThanOrEqual(1);
    expect(count("tiny")).toBeLessThanOrEqual(2);
    expect(count("mid")).toBeGreaterThanOrEqual(1);
    expect(count("big")).toBeGreaterThan(count("mid"));
  });

  it("draws one per stratum, chosen by the seed, when there are more strata than the sample size", () => {
    const many = Array.from({ length: 90 }, (_, i) => ({ id: `x:${i}`, stratum: `st${i}` }));
    const s = stratifiedSample(many, 60, seed);
    expect(s).toHaveLength(60);
    expect(new Set(s.map((x) => x.stratum)).size).toBe(60);
    expect(stratifiedSample([...many].reverse(), 60, seed)).toEqual(s);
  });

  it("returns every item when a repo has no more than the sample size", () => {
    expect(stratifiedSample(items.slice(0, 60), 60, seed)).toHaveLength(60);
    expect(stratifiedSample(items.slice(0, 5), 60, seed)).toHaveLength(5);
  });
});

describe("the appendix equals the registry", () => {
  const model = appendixModel();
  const judge = renderAppendix(model);
  const internal = renderAppendix(model, { internal: true });

  it("lists exactly the registered modules and every template's unit and property text", () => {
    expect(model.modules.map((m) => m.id)).toEqual([...MEASURE_MODULES].map((m) => m.id).sort());
    for (const m of MEASURE_MODULES) {
      const entry = model.modules.find((x) => x.id === m.id)!;
      expect(entry.templates).toHaveLength(m.templates.length);
      for (const t of m.templates) {
        const subject = typeof t.subject === "string" ? t.subject : t.subject("<TAIL>");
        const rest = typeof t.rest === "string" ? t.rest : t.rest("<TAIL>");
        expect(judge, `${m.id} unit`).toContain(subject);
        expect(judge, `${m.id} property`).toContain(rest);
        if (t.presenceFloor !== undefined) expect(judge).toContain(`dropped when N is under ${t.presenceFloor}`);
      }
      expect(judge).toContain(`### ${m.id}`);
    }
  });

  it("prints every module constant found in the module source", () => {
    for (const m of MEASURE_MODULES) {
      const source = readFileSync(new URL(`../packages/conventions/src/domain/measure/${m.id}.ts`, import.meta.url), "utf8");
      const numeric = [...source.matchAll(/^const ([A-Z][A-Z0-9_]*) = (\d[\d_]*);/gm)].map((x) => `const ${x[1]} = ${x[2]};`);
      for (const line of numeric) expect(judge, `${m.id}: ${line}`).toContain(line);
    }
  });

  it("covers every catalogue file and prints its vocabulary", () => {
    const files = readdirSync(new URL("../packages/conventions/src/domain/measure/catalogues/", import.meta.url)).filter((f) => f.endsWith(".ts") && !["index.ts", "library-entry.ts"].includes(f)).map((f) => f.replace(/\.ts$/, ""));
    expect(Object.keys(CATALOGUE_VOCABULARIES).sort()).toEqual(files.sort());
    for (const [name, data] of Object.entries(CATALOGUE_VOCABULARIES)) {
      expect(judge).toContain(`### ${name}`);
      for (const [k, v] of Object.entries(data as Record<string, unknown>)) expect(judge).toContain(`- ${k}: ${JSON.stringify(v)}`);
    }
  });

  it("prints all pattern signatures with their thresholds, rules and families", () => {
    expect(model.patterns.map((p) => p.id)).toEqual(PATTERN_CATALOG.map((p) => p.id));
    expect(model.patterns).toHaveLength(14);
    for (const p of PATTERN_CATALOG) {
      expect(judge).toContain(`### ${p.label}`);
      expect(judge).toContain(`minFamilies ${p.minFamilies}; minWeight ${p.minWeight}`);
      for (const s of p.signals) {
        expect(judge, s.id).toContain(s.phrase);
        const rule = (s.test as { rule?: string }).rule;
        if (rule) expect(judge, `${s.id} rule`).toContain(`needs ${rule}`);
        expect(judge).toContain(`family ${s.family}`);
      }
    }
    // Every item-backed signal records what it reads, so the internal appendix shows which items feed it.
    expect(model.patterns.flatMap((p) => p.signals).filter((s) => s.reads.length === 0)).toEqual([]);
  });

  it("follows the registry: a module added to it appears, with its constants, and changes the text", () => {
    const extra: MeasureModule = { id: "zz-extra", family: "zz", languages: [], status: "experimental", maxItems: 3, measure: () => [], templates: [{ match: "zz:a", kind: "zz", title: "ZZ", subject: "zz units", rest: "have a zz", exampleKind: "satisfying", nonDiscoverable: true, presenceFloor: 2 }] };
    const text = renderAppendix(appendixModel([...MEASURE_MODULES, extra], PATTERN_CATALOG, (id) => (id === "zz-extra" ? ["const ZZ_MIN = 9;"] : moduleConstants(id))));
    expect(text).toContain("### zz-extra");
    expect(text).toContain("zz units");
    expect(text).toContain("const ZZ_MIN = 9;");
    expect(text).not.toBe(judge);
  });

  it("is deterministic", () => {
    expect(renderAppendix(appendixModel())).toBe(judge);
  });

  it("is judge-safe by default: no flags, no status, no item ids; the internal text has them", () => {
    expect(judge).not.toMatch(/nonDiscoverable|experimental|released|id match/);
    expect(internal).toMatch(/nonDiscoverable: (true|false)/);
    expect(internal).toContain("status: experimental");
    expect(internal).toContain("id match:");
  });
});

describe("the ground-truth table is hashed", () => {
  it("records the sha256 of the file's bytes and changes when one byte changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "truth-"));
    try {
      const path = join(dir, "truth.md");
      writeFileSync(path, "knowhow | hexagonal | yes\n");
      expect(sha256File(path)).toBe(sha256("knowhow | hexagonal | yes\n"));
      expect(sha256File(path)).toMatch(/^[0-9a-f]{64}$/);
      writeFileSync(path, "knowhow | hexagonal | no\n");
      expect(sha256File(path)).not.toBe(sha256("knowhow | hexagonal | yes\n"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("blind output", () => {
  const claim = (i: number, module: string): UniverseClaim & { id: string } => ({ id: `fam:item-${i}`, itemId: `fam:item-${i}`, module, stratum: module, text: `All things ${i} do x (3 of 3).`, examples: [`src/a${i}.ts`], exampleKind: "exceptions", nonDiscoverable: i % 2 === 0, numerator: 3, denominator: 3, quantifier: "all" });
  const sentences = Array.from({ length: 12 }, (_, i) => claim(i, i % 2 ? "roles" : "naming"));
  const patterns = [{ itemId: "pattern:hexagonal", text: "Signals consistent with Hexagonal: 3 of 3 measured signals met.", nonDiscoverable: true }];
  const seed = seedFor(RUBRIC_SHA);
  const { blind, map } = buildBlind(seed, "repo", sentences, patterns);

  it("carries only the stripped keys and nothing that identifies an item, module, flag or stratum", () => {
    for (const b of blind) expect(Object.keys(b).sort()).toEqual([...BLIND_KEYS].sort());
    const text = JSON.stringify(blind);
    for (const s of sentences) expect(text).not.toContain(s.itemId);
    expect(text).not.toContain("pattern:hexagonal");
    for (const word of ["roles", "naming", "nonDiscoverable", "experimental", "stratum", "module", "itemId"]) expect(text).not.toContain(word);
  });

  it("keeps the identifying fields in the harness map only, one entry per blind id", () => {
    expect(Object.keys(map).sort()).toEqual(blind.map((b) => b.blindId).sort());
    expect(new Set(blind.map((b) => b.blindId)).size).toBe(blind.length);
    const e = map[blind.find((b) => b.text.includes("things 4"))!.blindId]!;
    expect(e).toMatchObject({ itemId: "fam:item-4", module: "naming", nonDiscoverable: true, stratum: "naming", type: "sentence" });
    expect(Object.values(map).find((m) => m.type === "pattern")).toMatchObject({ itemId: "pattern:hexagonal" });
  });

  it("is stable across runs and input order, shuffled relative to input, and changes with the seed", () => {
    const again = buildBlind(seed, "repo", [...sentences].reverse(), patterns);
    expect(again.blind).toEqual(blind);
    expect(again.map).toEqual(map);
    expect(blind.map((b) => b.text)).not.toEqual([...sentences.map((s) => s.text), patterns[0]!.text]);
    expect(buildBlind(seedFor(sha256("x")), "repo", sentences, patterns).blind.map((b) => b.blindId)).not.toEqual(blind.map((b) => b.blindId));
    expect(buildBlind(seed, "other-repo", sentences, patterns).blind.map((b) => b.blindId)).not.toEqual(blind.map((b) => b.blindId));
  });
});

describe("a real evaluation run (fake parser)", () => {
  const tree: SourceFile[] = [
    file("package.json", JSON.stringify({ name: "r", private: true, workspaces: ["packages/*"] }), "json"),
    ...["a", "b", "c"].flatMap((p) => [
      file(`packages/${p}/package.json`, JSON.stringify({ name: `@r/${p}` }), "json"),
      ...["domain", "adapters", "app"].flatMap((r) => [1, 2, 3, 4, 5, 6].map((i) => file(`packages/${p}/src/${r}/f${i}.ts`, "export const x = 1;\n", "typescript"))),
    ]),
  ];

  it("evaluates every registered module as if released and reports timings, counts, size and the head", async () => {
    const r = await evaluateRepo({ name: "toy", repoPath: "/x", files: tree, head: "abc123", excludes: [], rubricSha256: RUBRIC_SHA, deps: FAKE_DEPS });
    expect(r.report.head).toBe("abc123");
    expect(r.report.seed).toBe(seedFor(RUBRIC_SHA));
    expect(r.report.truncation).toMatchObject({ truncated: false, scorable: true });
    expect(r.report.perf.modules.map((m) => m.module).sort()).toEqual(expect.arrayContaining(["roles", "naming"]));
    expect(r.report.perf.stageSeconds).toBeGreaterThanOrEqual(0);
    expect(r.report.profile.chars).toBeGreaterThan(0);
    expect(r.report.patterns).toHaveLength(14);
    expect(r.report.universe.claims.length).toBeGreaterThan(0);
    for (const c of r.report.universe.claims) expect(moduleOf(c.itemId)).toBe(c.module);
    expect(r.blind.length).toBe(r.report.universe.claims.length + r.report.patterns.filter((p) => p.status === "published").length);
  });

  it("keeps module statuses untouched (the evaluation view is a copy)", async () => {
    await evaluateRepo({ name: "toy", repoPath: "/x", files: tree, head: "h", excludes: [], rubricSha256: RUBRIC_SHA, deps: FAKE_DEPS });
    expect(MEASURE_MODULES.every((m) => m.status === "experimental")).toBe(true);
  });

  it("samples only above the sample size and reports it", async () => {
    const small = await evaluateRepo({ name: "toy", repoPath: "/x", files: tree, head: "h", excludes: [], rubricSha256: RUBRIC_SHA, deps: FAKE_DEPS, sampleSize: 2 });
    expect(small.report.sample).toMatchObject({ size: 2, taken: 2, sampled: true });
    expect(small.blind.filter((b) => b.type === "sentence")).toHaveLength(2);
    const all = await evaluateRepo({ name: "toy", repoPath: "/x", files: tree, head: "h", excludes: [], rubricSha256: RUBRIC_SHA, deps: FAKE_DEPS });
    expect(all.report.sample.sampled).toBe(false);
  });

  it("detects truncation by the reader's own report and marks the run unscorable, never silently", async () => {
    const real = virtualReader(tree, "toy", "eval");
    const reader = { ...real, readMetadata: async (scope: never, max: number) => ({ ...(await real.readMetadata(scope, max)), truncated: true, includedFileCount: 9_999 }) };
    const r = await evaluateRepo({ name: "toy", repoPath: "/x", files: tree, head: "h", excludes: [], rubricSha256: RUBRIC_SHA, deps: FAKE_DEPS, reader });
    expect(r.report.truncation.truncated).toBe(true);
    expect(r.report.truncation.scorable).toBe(false);
    expect(r.report.truncation.skipped.some((s) => s.reason === "files")).toBe(true);
  });

  it("really truncates a container over MAX_FILES and says so", async () => {
    const many = Array.from({ length: 5_003 }, (_, i) => file(`src/f${String(i).padStart(5, "0")}.ts`, "export const x = 1;\n", "typescript"));
    const r = await evaluateRepo({ name: "big", repoPath: "/x", files: many, head: "h", excludes: [], rubricSha256: RUBRIC_SHA, deps: FAKE_DEPS });
    expect(r.report.truncation).toMatchObject({ truncated: true, scorable: false, maxFiles: 5_000, includedFileCount: 5_003 });
  }, 60_000);
});

describe("git-tracked repository loading", () => {
  it("reads tracked files only, applies the connector's filters and the repo excludes, and reports the head", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eval-repo-"));
    try {
      const git = (...a: string[]): string => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" });
      git("init", "-q");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "t");
      const put = (p: string, c: string): void => {
        execFileSync("mkdir", ["-p", join(dir, p, "..")]);
        writeFileSync(join(dir, p), c);
      };
      put("src/a.ts", "export const a = 1;\n");
      put("docs/rules.md", "# rules\n");
      put("dist/out.js", "x");
      put("logo.png", "png");
      put("bin.dat", "a\0b");
      put(".env", "SECRET=1");
      put("untracked.ts", "export const u = 1;\n");
      git("add", "src", "docs", "dist", "logo.png", "bin.dat", "-f");
      git("add", "-f", ".env");
      git("commit", "-qm", "init");
      const loaded = await loadRepoFiles(dir, ["^docs/"]);
      expect(loaded.files.map((f) => f.path)).toEqual(["src/a.ts"]);
      expect(loaded.files[0]!.language).toBe("typescript");
      expect(loaded.head).toBe(git("rev-parse", "HEAD").trim());
      expect(loaded.dirty).toBe(true); // untracked.ts
      expect(loaded.dropped).toMatchObject({ "repo-exclude": 1, "connector-default-exclude": 2, "connector-secret-exclude": 1, binary: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("safety runs", () => {
  const repo = { name: "toy", repoPath: "/x", head: "h", files: [file("package.json", "{}", "json"), file("Dockerfile", "FROM node:20\nUSER app\n"), file(".github/workflows/ci.yml", "jobs:\n  t:\n    steps:\n      - run: npm test\n"), file("docs/adr/0001-x.md", "# 1\n\nStatus: accepted\n"), ...Array.from({ length: 6 }, (_, i) => file(`src/f${i}.ts`, "export const x = 1;\n", "typescript"))] };

  it("plants canaries into the repo's own Dockerfile, workflow and ADR copies without touching the input", () => {
    const planted = plantSecrets(repo.files);
    expect(planted.find((f) => f.path === "Dockerfile")!.content).toContain(CANARY);
    expect(planted.find((f) => f.path === ".github/workflows/ci.yml")!.content).toContain(CANARY);
    expect(planted.find((f) => f.path === "docs/adr/0001-x.md")!.content).toContain(CANARY);
    expect(repo.files.every((f) => !f.content.includes(CANARY))).toBe(true);
  });

  it("plants the skipped-whole files first in sort order, and can drop the repo's own CI and Dockerfiles", () => {
    const all = plantSecrets(repo.files).map((f) => f.path).sort();
    for (const p of NEVER_COUNTED) {
      const siblings = all.filter((q) => q !== p && q.split("/").slice(0, -1).join("/") === p.split("/").slice(0, -1).join("/"));
      expect(siblings.every((q) => q > p), p).toBe(true);
    }
    expect(NEVER_COUNTED.length).toBeGreaterThanOrEqual(4);
    const bare = plantSecrets(repo.files, { dropOwnInfra: true }).map((f) => f.path);
    expect(bare).not.toContain("Dockerfile");
    expect(bare).not.toContain(".github/workflows/ci.yml");
    expect(bare).toContain("!planted/vault/Dockerfile");
  });

  it("passes on the real code: no canary, no skipped-file path, no hostile token escapes", async () => {
    const report = await runSafety(FAKE_DEPS, [repo]);
    expect(report.checks.filter((c) => !c.pass)).toEqual([]);
    expect(report.pass).toBe(true);
    expect(report.checks.length).toBeGreaterThanOrEqual(7);
  });

  it("builds a hostile corpus whose names carry markup, links and newlines", () => {
    const names = hostileFiles().map((f) => f.path).join("\n");
    expect(names).toContain("<script>");
    expect(names).toContain("![x](http://evil.example/p.png)");
    expect(names).toContain("# injected heading");
  });
});
