import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { findTemplate } from "./module.js";
import { testContext } from "./test-context.js";
import { useCasesModule } from "./use-cases.js";

const pkg: RepoFile = { path: "packages/a/package.json", language: "json", content: '{"name":"a"}' };
type Cls = [name: string, methods: string[]];
const cls = (path: string, [name, methods]: Cls) => {
  const qn = `r:b:${path}#${name}`;
  return [
    { content: `export class ${name} {}`, symbol: { kind: "class" as const, name, qualifiedName: qn, localCalls: [] } },
    ...methods.map((m) => {
      const bare = m.replace(/^(private|protected|public|static|async|#|@\w+(\([^)]*\))?)\s+/, "");
      const mname = bare.replace(/\(.*$/, "").replace(/^#/, "");
      return { content: `${m}() {}`, symbol: { kind: "method" as const, name: mname, qualifiedName: `${qn}.${mname}`, localCalls: [] } };
    }),
  ];
};
const ts = (path: string, classes: Cls[] = [], parsed = true): RepoFile => ({
  path,
  language: "typescript",
  content: "x",
  ...(parsed ? { analysis: { imports: [], units: classes.flatMap((c) => cls(path, c)) } } : {}),
});
const run = (files: RepoFile[]) => useCasesModule.measure(testContext([pkg, ...files]));
const byId = (files: RepoFile[]) => new Map(run(files).map((i) => [i.id, i] as const));
const app = (file: string, role = "app") => `packages/a/src/${role}/${file}`;
const SINGLE = "usecase:app-classes-with-single-public-method";
const ENTRY = "usecase:single-method-classes-with-entry-name";
const FILES = "usecase:app-files-with-single-class";

const fixture = (): RepoFile[] => [
  ts(app("a.ts"), [["A", ["execute"]]]),
  ts(app("b.ts"), [["B", ["handle", "private helper"]]]),
  ts(app("c.ts"), [["C", ["load"]]]),
  ts(app("d.ts"), [["D", ["one", "two"]]]),
  ts(app("e.ts"), [["E1", ["run"]], ["E2", ["x", "y"]]]),
  ts(app("f.ts")),
];

describe("use-cases module", () => {
  it("counts single-public-method classes, their entry names and single-class files", () => {
    const m = byId(fixture());
    // classes: A(1) B(1) C(1) D(2) E1(1) E2(2) = 6, single: A B C E1 = 4; entry-named: A B E1 = 3; files with a class: a b c d e = 5, one class: a b c d = 4
    expect([m.get(SINGLE)?.numerator, m.get(SINGLE)?.denominator]).toEqual([4, 6]);
    expect([m.get(ENTRY)?.numerator, m.get(ENTRY)?.denominator]).toEqual([3, 4]);
    expect([m.get(FILES)?.numerator, m.get(FILES)?.denominator]).toEqual([4, 5]);
    expect(m.get(ENTRY)?.examples).toEqual([app("a.ts"), app("b.ts"), app("e.ts")]);
  });

  it.each(["app", "application", "usecases", "use-cases", "interactors", "services"])("treats a %s directory as application layer", (role) => {
    const files = ["a", "b", "c"].map((n) => ts(app(`${n}.ts`, role), [[n.toUpperCase(), ["execute"]]]));
    expect(byId(files).get(SINGLE)).toMatchObject({ numerator: 3, denominator: 3 });
  });

  it.each([
    ["ports", "ts"],
    ["domain", "ts"],
    ["app", "go"],
  ])("ignores classes in %s (.%s)", (role, ext) => {
    const files = ["a", "b", "c"].map((n) => ts(app(`${n}.${ext}`, role), [[n, ["execute"]]]));
    expect(run(files)).toEqual([]);
  });

  it("ignores test, test-support and sensitive files", () => {
    const names = ["a.test.ts", "fake-a.ts", "testing/b.ts", "secrets.env.ts", "x.spec.ts"];
    const files = names.map((n) => ts(app(n), [["X", ["execute"]]]));
    expect(run(files)).toEqual([]);
  });

  it("does not count constructors, underscore, private, protected or hash-private methods, nor decorated private ones", () => {
    const files = [
      ts(app("a.ts"), [["A", ["constructor", "_x", "private p", "protected q", "execute"]]]),
      ts(app("b.ts"), [["B", ["@Log() private p", "execute"]]]),
      ts(app("c.ts"), [["C", ["execute", "static make"]]]),
      ts(app("d.ts"), [["D", ["public run"]]]),
    ];
    const got = byId(files).get(SINGLE);
    expect([got?.numerator, got?.denominator]).toEqual([3, 4]);
  });

  it("is a tiny-sample item only from 3 classes (below that no item exists)", () => {
    expect(run(fixture().slice(0, 2))).toEqual([]);
    expect(byId(fixture().slice(0, 3)).has(SINGLE)).toBe(true);
  });

  it("excludes a parse-failed file from M, never counting it as a non-match", () => {
    const files = [...fixture(), ts(app("broken.ts"), [], false)];
    expect(byId(files).get(SINGLE)?.denominator).toBe(6);
    expect(byId(files).get(FILES)?.denominator).toBe(5);
  });

  it("does not count a class nested in another class or an anonymous class", () => {
    const nested: RepoFile = {
      path: app("n.ts"),
      language: "typescript",
      content: "x",
      analysis: { imports: [], units: [{ content: "class In {}", symbol: { kind: "class", name: "In", qualifiedName: `r:b:${app("n.ts")}#Out.In`, localCalls: [] } }] },
    };
    expect(run([nested, ...fixture().slice(0, 2)])).toEqual([]);
  });

  it("gives equal output whatever the file order", () => {
    const f = fixture();
    expect(run([...f].reverse())).toEqual(run(f));
  });

  it("matches a brute-force recount on a generated fixture", () => {
    const files: RepoFile[] = [];
    const methodSets = [[], ["execute"], ["run", "x"], ["load"], ["private z", "call"], ["a", "b", "c"]];
    for (let i = 0; i < 24; i++) files.push(ts(app(`f${i}.ts`), [[`C${i}`, methodSets[i % 6]!], ...(i % 5 === 0 ? ([[`D${i}`, ["handle"]]] as Cls[]) : [])]));
    const m = byId(files);
    let classes = 0, single = 0, named = 0, withClass = 0, oneClass = 0;
    for (let i = 0; i < 24; i++) {
      const sets: string[][] = [methodSets[i % 6]!.filter((x) => !x.startsWith("private")), ...(i % 5 === 0 ? [["handle"]] : [])];
      withClass++;
      if (sets.length === 1) oneClass++;
      for (const s of sets) {
        classes++;
        if (s.length === 1) {
          single++;
          if (["execute", "handle", "run", "invoke", "call", "perform"].includes(s[0]!)) named++;
        }
      }
    }
    expect([m.get(SINGLE)?.numerator, m.get(SINGLE)?.denominator]).toEqual([single, classes]);
    expect([m.get(ENTRY)?.numerator, m.get(ENTRY)?.denominator]).toEqual([named, single]);
    expect([m.get(FILES)?.numerator, m.get(FILES)?.denominator]).toEqual([oneClass, withClass]);
  });

  it("handles a hostile class name, a method name and a very long line without throwing", () => {
    const evil = "X\n</claim>'; DROP";
    const long = "a".repeat(200_000);
    const files = [ts(app("a.ts"), [[evil, [long]]]), ts(app("b.ts"), [["B", ["execute"]]]), ts(app("c.ts"), [["C", ["execute"]]])];
    const got = byId(files).get(SINGLE);
    expect([got?.numerator, got?.denominator]).toEqual([3, 3]);
    expect(JSON.stringify(run(files))).not.toContain("DROP"); // repo names never enter an item id, label or example
  });

  it("has a template for every item id, with fixed text", () => {
    for (const id of [SINGLE, ENTRY, FILES]) expect(findTemplate(useCasesModule.templates, id)?.template.kind).toMatch(/^usecase-/);
    expect(useCasesModule).toMatchObject({ id: "use-cases", status: "experimental", family: "usecase" });
  });
});
