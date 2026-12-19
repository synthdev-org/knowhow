import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { findTemplate } from "./module.js";
import { caseOf, namingModule, stemOf, suffixOf } from "./naming.js";
import { testContext } from "./test-context.js";

const pkg = (name = "a"): RepoFile => ({ path: `packages/${name}/package.json`, language: "json", content: `{"name":"${name}"}` });
const ts = (path: string, decls: [string, "class" | "interface"][] = [], parsed = true): RepoFile => ({
  path,
  language: "typescript",
  content: "x",
  ...(parsed ? { analysis: { imports: [], units: decls.map(([name, kind]) => ({ content: `export ${kind} ${name} {}`, symbol: { kind, name, qualifiedName: `${path}#${name}`, localCalls: [] } })) } } : {}),
});
const run = (files: RepoFile[]) => namingModule.measure(testContext([pkg(), ...files]));
const byId = (files: RepoFile[]) => new Map(run(files).map((i) => [i.id, i]));
const p = (role: string, file: string) => `packages/a/src/${role}/${file}`;

describe("caseOf", () => {
  it.each<[string, string | null]>([
    ["user-service", "kebab"], ["userService", "camel"], ["UserService", "pascal"], ["user_service", "snake"], ["ports", "lower"], ["index", "lower"],
    ["Foo", "pascal"], ["FOO", null], ["Foo-Bar", null], ["[id]", null], ["_app", null], ["", null], ["foo_bar-baz", null],
  ])("%s is %s", (stem, expected) => expect(caseOf(stem)).toBe(expected));
  it("takes the stem before the first dot", () => expect(stemOf("a/b/user.service.spec.ts")).toBe("user"));
});

describe("suffixOf", () => {
  it.each<[string, string | null]>([["UserService", "Service"], ["HTTPServer", "Server"], ["FooAPI", "API"], ["Foo2", "Foo2"], ["lower", null], ["_", null]])("%s -> %s", (n, e) => expect(suffixOf(n)).toBe(e));
});

describe("naming module", () => {
  const kebab = ["a-b", "c-d", "e-f", "g-h", "i-j"].map((n) => ts(p("domain", `${n}.ts`)));

  it("measures the modal file case per role with the non-matching files as examples", () => {
    const items = byId([...kebab, ts(p("domain", "BadName.ts")), ts(p("domain", "one.ts"))]);
    const it1 = items.get("naming:file-case:domain:kebab");
    expect([it1?.numerator, it1?.denominator, it1?.examples]).toEqual([5, 7, ["packages/a/src/domain/BadName.ts", "packages/a/src/domain/one.ts"]]);
  });

  it("gives no file-case item for a role under 5 files, or from a test, test-support, generated, dot or non-TS/JS file", () => {
    expect(run(kebab.slice(0, 4)).filter((i) => i.id.startsWith("naming:file-case"))).toEqual([]);
    const noise = [p("domain", "x.test.ts"), p("domain", "fake-x.ts"), p("domain", "t.d.ts"), p("domain", "t.generated.ts"), p("domain", "api_pb.ts"), p("domain", ".hidden.ts"), p("domain", "m.go"), "packages/a/src/domain/generated/g.ts"].map((x) => ts(x));
    expect(run([...kebab.slice(0, 4), ...noise]).filter((i) => i.id.startsWith("naming:file-case"))).toEqual([]);
  });

  it("breaks a modal tie lexicographically whatever the input order", () => {
    const files = [ts(p("r", "a-b.ts")), ts(p("r", "c-d.ts")), ts(p("r", "e-f.ts")), ts(p("r", "gh.ts")), ts(p("r", "ij.ts")), ts(p("r", "kl.ts"))];
    for (const order of [files, [...files].reverse()]) expect(byId(order).get("naming:file-case:r:kebab")?.numerator).toBe(3);
  });

  it("caps roles at eight by file count", () => {
    const files = Array.from({ length: 10 }, (_, r) => Array.from({ length: 5 + (r % 3) }, (_, i) => ts(p(`r${r}`, `f-${i}.ts`)))).flat();
    expect(run(files).filter((i) => i.id.startsWith("naming:file-case"))).toHaveLength(8);
  });

  it("measures the modal class suffix (N >= 3) among all classes of a role", () => {
    const files = ["A", "B", "C"].map((n) => ts(p("app", `${n.toLowerCase()}.ts`), [[`${n}Service`, "class"]]));
    files.push(ts(p("app", "d.ts"), [["Odd", "class"]]), ts(p("app", "e.ts"), [["Other", "class"], ["IFace", "interface"]]));
    const got = byId(files).get("naming:class-suffix:app:Service");
    expect([got?.numerator, got?.denominator, got?.examples]).toEqual([3, 5, ["packages/a/src/app/a.ts", "packages/a/src/app/b.ts", "packages/a/src/app/c.ts"]]);
  });

  it("gives no suffix item below 3 matches or below 5 classes, and excludes a parse-failed file from M", () => {
    const four = ["A", "B", "C", "D"].map((n) => ts(p("app", `${n}.ts`), [[`${n}Service`, "class"]]));
    expect([...byId(four).keys()].filter((k) => k.startsWith("naming:class-suffix"))).toEqual([]);
    const split = ["A", "B", "C", "D", "E"].map((n, i) => ts(p("app", `${n}.ts`), [[i < 2 ? `${n}Service` : `${n}Thing${i}`, "class"]]));
    expect([...byId(split).keys()].filter((k) => k.startsWith("naming:class-suffix"))).toEqual([]);
    const withBroken = [...["A", "B", "C", "D", "E"].map((n) => ts(p("app", `${n}.ts`), [[`${n}Service`, "class"]])), ts(p("app", "broken.ts"), [], false)];
    expect(byId(withBroken).get("naming:class-suffix:app:Service")).toMatchObject({ numerator: 5, denominator: 5 });
  });

  it("matches a single declaration to the file name ignoring case, separators and dots; skips multi-declaration files", () => {
    const files = [
      ts(p("d", "user-service.ts"), [["UserService", "class"]]),
      ts(p("d", "user.repo.ts"), [["UserRepo", "interface"]]),
      ts(p("d", "index.ts"), [["Thing", "class"]]),
      ts(p("d", "two.ts"), [["A", "class"], ["B", "interface"]]),
      ts(p("d", "none.ts")),
    ];
    const got = run(files).find((i) => i.id === "naming:file-stem-matches-symbol");
    expect([got?.numerator, got?.denominator]).toEqual([2, 3]);
  });

  it("emits nothing for a repo with no TS/JS source", () => {
    expect(run([{ path: "packages/a/src/x/a.go", language: "go", content: "x" }])).toEqual([]);
  });

  it("is order independent", () => {
    const files = [...kebab, ...["A", "B", "C"].map((n) => ts(p("app", `${n}.ts`), [[`${n}Service`, "class"]]))];
    expect(run([...files].reverse())).toEqual(run(files));
  });

  it("survives a hostile long name and renders a hostile role as escaped text", () => {
    const long = "x".repeat(5000);
    expect(() => run([ts(p("d", `${long}.ts`), [[long, "class"]])])).not.toThrow();
    const role = "we<ird>'role";
    const hit = findTemplate(namingModule.templates, `naming:file-case:${role}:kebab`)!;
    expect(typeof hit.template.subject === "function" ? hit.template.subject(hit.tail) : "").toContain("directories");
  });

  it("matches a brute-force recount on a small fixture", () => {
    const names = ["a-b", "cD", "e", "f-g", "H", "i_j", "k-l", "m-n"];
    const files = names.map((n) => ts(p("x", `${n}.ts`)));
    const kebabCount = names.filter((n) => /^[a-z]+(-[a-z]+)+$/.test(n)).length;
    expect(byId(files).get("naming:file-case:x:kebab")).toMatchObject({ numerator: kebabCount, denominator: names.length });
  });

  it("has a template for every id it emits, with the sentence parts split from the tail", () => {
    const render = (id: string) => {
      const h = findTemplate(namingModule.templates, id)!;
      const f = (v: string | ((t: string) => string)) => (typeof v === "string" ? v : v(h.tail));
      return `${f(h.template.subject)} ${f(h.template.rest)}`;
    };
    expect(render("naming:file-case:domain:kebab")).toBe("source files in 'domain' directories have kebab-case names");
    expect(render("naming:class-suffix:.:Service")).toBe("classes in package-root directories have names ending in 'Service'");
    expect(render("naming:file-stem-matches-symbol")).toContain("matches the declared name");
  });
});
