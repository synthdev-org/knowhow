import { describe, expect, it } from "vitest";

import { MAX_SHAPE_TOKENS } from "../caps.js";
import type { RuleUnit } from "../dtos.js";
import { file, unit, workspace } from "./rule-fixtures.js";
import { verifyRules } from "./verify.js";

const one = (u: RuleUnit, files = workspace()) => verifyRules([u], files);
const evidenceOf = (u: RuleUnit, files = workspace()) => one(u, files).rules[0]?.evidence;

describe("S1 forbid-import (oracle: an independent text recount of the fixture)", () => {
  it.each([
    [5, 2],
    [5, 0],
    [8, 8],
    [3, 1],
  ])("a has %i files, %i import b: evidence equals the hand count", (n, imp) => {
    const files = workspace({ aFiles: n, aImportsB: imp });
    const oracle = files.filter((f) => f.path.startsWith("packages/a/src/") && f.content!.includes('from "@x/b"')).map((f) => f.path);
    expect(oracle).toHaveLength(imp);
    const [e] = evidenceOf(unit({ text: "`@x/a` must not import `@x/b`." }), files)!;
    expect(e).toMatchObject({ kind: "import-edges", numerator: imp, denominator: n, measuredBy: "S1:forbid-import" });
    expect(e!.examples).toEqual(oracle.slice(0, 5));
  });
  it("accepts a directory slot on both sides and a relative import into it", () => {
    const files = workspace({ extra: [file("packages/a/src/x.ts", 'import { o } from "../../b/src/other";\n')], aFiles: 3, aImportsB: 0 });
    const [e] = evidenceOf(unit({ text: "Do not import `packages/b/src` in `packages/a/src`." }), files)!;
    expect(e).toMatchObject({ numerator: 1, denominator: 4, examples: ["packages/a/src/x.ts"] });
  });
  it("an external module B counts specifier prefixes, and a declared-but-unimported one gives 0", () => {
    const files = workspace({ aFiles: 4, aImportsB: 0, extra: [file("packages/a/src/z.ts", 'import _ from "lodash/fp";\n')] });
    expect(evidenceOf(unit({ text: "`@x/a` must never import `lodash`." }), files)![0]).toMatchObject({ numerator: 1, denominator: 5 });
  });
  it("ABSTAINS referent_missing when A or B names nothing in the container", () => {
    for (const text of ["`@x/zzz` must not import `@x/b`.", "`@x/a` must not import `@x/zzz`.", "`nope/dir` must not import `@x/b`."]) {
      const r = one(unit({ text }));
      expect(r.rules).toEqual([]);
      expect(r.abstained["contributor-doc"]).toEqual({ referent_missing: 1 });
    }
  });
  it("ABSTAINS vacuous when A has fewer than 3 source files", () => {
    const r = one(unit({ text: "`@x/a` must not import `@x/b`." }), workspace({ aFiles: 2, aImportsB: 1 }));
    expect(r.rules).toEqual([]);
    expect(r.abstained["contributor-doc"]).toEqual({ vacuous: 1 });
  });
  it("a package and itself is not a boundary rule: documented-only, not abstained", () => {
    expect(one(unit({ text: "`@x/a` must not import `@x/a`." })).rules[0]!.evidence).toEqual([]);
  });
  it("test files and parse-independent: a test importing b is not an A source file", () => {
    const files = workspace({ aFiles: 3, aImportsB: 0, extra: [file("packages/a/src/f0.test.ts", 'import { b } from "@x/b";\n')] });
    expect(evidenceOf(unit({ text: "`@x/a` must not import `@x/b`." }), files)![0]).toMatchObject({ numerator: 0, denominator: 3 });
  });
});

describe("S2/S3 token scans", () => {
  const src = (n: number, body: (i: number) => string) => Array.from({ length: n }, (_, i) => file(`packages/c/src/g${i}.ts`, body(i)));
  it("counts word-bounded occurrences on non-comment lines of non-test sources (oracle recount)", () => {
    const files = workspace({
      extra: [
        ...src(6, (i) => (i < 2 ? "const x = console.log(1);\n" : i === 2 ? "// console.log is banned\n" : i === 3 ? "const myconsole.logger = 1;\n" : "export const q = 1;\n")),
        file("packages/c/src/g9.test.ts", "console.log(1);\n"),
      ],
    });
    const [e] = evidenceOf(unit({ text: "Never use `console.log`." }), files)!;
    const population = files.filter((f) => /\.ts$/.test(f.path) && !f.path.endsWith(".test.ts"));
    expect(e).toMatchObject({ kind: "token-occurrence", numerator: 2, denominator: population.length, measuredBy: "S2:forbid-token" });
    expect(e!.examples).toEqual(["packages/c/src/g0.ts", "packages/c/src/g1.ts"]);
  });
  it("ABSTAINS vacuous under 3 source files", () => {
    const r = verifyRules([unit({ text: "Never use `eval`." })], [file("a.ts", "eval(1);\n"), file("b.ts", "x\n")]);
    expect(r.abstained["contributor-doc"]).toEqual({ vacuous: 1 });
  });
  it("S3 gives the exceptions (Y) then the adoption (X) over one population, and abstains when neither exists", () => {
    const files = [...src(4, (i) => (i === 0 ? "import m from 'moment';\n" : i === 1 ? "import d from 'dayjs';\n" : "export const z = 1;\n"))];
    const r = verifyRules([unit({ text: "Use `dayjs` instead of `moment`." }), unit({ text: "Use `luxon` instead of `joda`." })], files);
    expect(r.rules).toHaveLength(1);
    expect(r.rules[0]!.evidence.map((e) => [e.label, e.numerator, e.denominator])).toEqual([["source files containing moment", 1, 4], ["source files containing dayjs", 1, 4]]);
    expect(r.abstained["contributor-doc"]).toEqual({ referent_missing: 1 });
  });
  it(`spends at most ${MAX_SHAPE_TOKENS} distinct tokens: later rules stay documented-only, never a partial count`, () => {
    const files = src(4, () => "export const z = 1;\n");
    const units = Array.from({ length: MAX_SHAPE_TOKENS + 3 }, (_, i) => unit({ text: `Never use \`tok${i}\`.`, startLine: i + 1, endLine: i + 1 }));
    const r = verifyRules(units, files);
    expect(r.rules).toHaveLength(MAX_SHAPE_TOKENS + 3);
    expect(r.rules.filter((x) => x.evidence.length > 0)).toHaveLength(MAX_SHAPE_TOKENS);
    expect(r.rules.slice(MAX_SHAPE_TOKENS).every((x) => x.evidence.length === 0)).toBe(true);
  });
  it("a repeated token is scanned once and does not spend the budget twice", () => {
    const files = src(4, () => "export const z = 1;\n");
    const units = Array.from({ length: MAX_SHAPE_TOKENS + 5 }, (_, i) => unit({ text: "Never use `eval`.", path: `d${i}.md` }));
    expect(verifyRules(units, files).rules.every((x) => x.evidence.length === 1)).toBe(true);
  });
});

describe("S4 tsconfig, S5 gate link, S6 test framework", () => {
  it("S4 counts tsconfig files that literally set the key and lists the others", () => {
    const files = [file("tsconfig.json", '{\n  "compilerOptions": {\n    "strict": true\n  }\n}'), file("a/tsconfig.json", '{\n  "compilerOptions": {\n    "strict": true, // on\n  }\n}'), file("b/tsconfig.json", '{ "extends": "../tsconfig.json" }')];
    const [e] = evidenceOf(unit({ text: '"strict": true', sourceClass: "tsconfig", unitKind: "setting", modal: null }), files)!;
    expect(e).toMatchObject({ kind: "setting-coverage", numerator: 2, denominator: 3 });
    expect(e!.examples).toEqual(["b/tsconfig.json"]);
  });
  it("S5 attaches a script-gated link ONLY for an enforced unit; an unenforced command stays evidence-less", () => {
    const gated = unit({ text: "pnpm lint", sourceClass: "ci", unitKind: "command", modal: null, path: ".github/workflows/ci.yml", startLine: 9, endLine: 9, enforcement: "enforced", gateLinks: [{ path: ".github/workflows/ci.yml", line: 9 }] });
    const hook = unit({ text: "pnpm lint", sourceClass: "hooks", unitKind: "command", modal: null, path: "lefthook.yml", enforcement: "enforced", gateLinks: [{ path: "lefthook.yml", line: 3 }] });
    const loose = unit({ text: '"test": "vitest"', sourceClass: "scripts", unitKind: "command", modal: null, path: "package.json" });
    const r = verifyRules([gated, hook, loose], workspace());
    expect(r.rules.map((x) => x.evidence.map((e) => [e.kind, e.label, e.numerator, e.denominator]))).toEqual([
      [["script-gated", "run by ci at .github/workflows/ci.yml:L9", 1, 1]],
      [["script-gated", "run by hook at lefthook.yml:L3", 1, 1]],
      [],
    ]);
  });
  it("S6 reuses the test-import measure by id and abstains when no test imports F or under 3 tests", () => {
    const t = (n: number, f: boolean) => Array.from({ length: n }, (_, i) => file(`packages/c/src/t${i}.test.ts`, `${f && i < 2 ? 'import { it } from "vitest";\n' : ""}it("x", () => {});\n`));
    const [e] = evidenceOf(unit({ text: "Write tests with `vitest`." }), [...workspace(), ...t(4, true)])!;
    expect(e).toMatchObject({ kind: "framework-usage", numerator: 2, denominator: 4, measuredBy: "test:imports-module:vitest" });
    expect(verifyRules([unit({ text: "Write tests with `vitest`." })], [...workspace(), ...t(4, false)]).abstained["contributor-doc"]).toEqual({ referent_missing: 1 });
    expect(verifyRules([unit({ text: "Write tests with `vitest`." })], [...workspace(), ...t(2, true)]).abstained["contributor-doc"]).toEqual({ vacuous: 1 });
  });
});

describe("laws", () => {
  const sample = [
    unit({ text: "`@x/a` must not import `@x/b`.", startLine: 1, endLine: 1 }),
    unit({ text: "Never use `console.log`.", startLine: 2, endLine: 2 }),
    unit({ text: "Keep functions small and readable.", startLine: 3, endLine: 3 }),
    unit({ text: "`@x/ghost` must not import `@x/b`.", startLine: 4, endLine: 4 }),
  ];
  it("an unmappable rule is kept, evidence-less (documented-only), and its text is never altered", () => {
    const r = verifyRules(sample, workspace());
    const free = r.rules.find((x) => x.text === "Keep functions small and readable.")!;
    expect(free.evidence).toEqual([]);
    expect(r.rules.map((x) => x.text)).toEqual(sample.filter((s) => !s.text.includes("ghost")).map((s) => s.text));
  });
  it("is deterministic and independent of input order", () => {
    const files = workspace();
    const a = verifyRules(sample, files);
    const b = verifyRules([...sample].reverse(), [...files].reverse());
    const key = (r: ReturnType<typeof verifyRules>) => JSON.stringify([r.rules.map((x) => [x.ruleId, x.evidence]).sort(), r.abstained]);
    expect(key(b)).toBe(key(a));
  });
  it("every evidence item satisfies numerator <= denominator and keeps at most 5 examples", () => {
    const files = workspace({ aFiles: 12, aImportsB: 12 });
    for (const e of verifyRules(sample, files).rules.flatMap((x) => x.evidence)) {
      expect(e.numerator).toBeLessThanOrEqual(e.denominator);
      expect(e.examples.length).toBeLessThanOrEqual(5);
    }
  });
  it("does not mutate its input", () => {
    const before = JSON.stringify(sample);
    verifyRules(sample, workspace());
    expect(JSON.stringify(sample)).toBe(before);
  });
});
