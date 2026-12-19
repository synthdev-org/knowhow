import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { testContext } from "./test-context.js";
import { creatorsOf, hasLayeringEvidence, isArchitecturalRole, manifestPredictsImports, modalCell, roleCountsFor, envReadSites, isExportedUnit, isTestSupportPath, textImportSpecifiers } from "./shared.js";

const file = (path: string, content?: string): RepoFile => ({ path, language: path.endsWith(".sql") ? "sql" : "typescript", ...(content !== undefined ? { content } : {}) });

describe("isTestSupportPath", () => {
  it.each([
    "packages/a/src/foo.test.ts",
    "packages/a/src/testing/in-memory.ts",
    "apps/server/src/projects-runtime/test-support.ts",
    "packages/projects/src/app/github-test-support.ts",
    "packages/connectors/runtime/src/domain/fake-connector.ts",
    "packages/a/src/fake-clock.ts",
  ])("treats %s as test support", (path) => {
    expect(isTestSupportPath(path)).toBe(true);
  });

  it.each(["packages/a/src/domain/ports.ts", "packages/a/src/latest-version.ts", "packages/a/src/fakes.ts", "packages/a/src/contesting.ts", "packages/a/src/domain/test-utils-doc.md"])("keeps %s as production", (path) => {
    expect(isTestSupportPath(path)).toBe(false);
  });
});

describe("isExportedUnit", () => {
  it.each<[string, string, boolean]>([
    ["a plain export", "export class A {}", true],
    ["an export default", "export default class A {}", true],
    ["an abstract export", "export abstract class A {}", true],
    ["a decorator before export", "@Injectable()\nexport class Svc {}", true],
    ["several decorators, one with nested parentheses and an object", '@Module({ providers: [foo(1)] })\n@Scope("x")\nexport class M {}', true],
    ["a decorator with no arguments", "@Sealed export class A {}", true],
    ["an unexported class", "class A {}", false],
    ["an unexported decorated class", "@Injectable()\nclass A {}", false],
    ["text that merely contains export later", "const x = 1; export const y = 2", false],
    ["an identifier starting with export", "exporter()", false],
    ["an unbalanced decorator is not guessed", "@Dec(((\nexport class A {}", false],
    ["an overlong decorator is not guessed", `@Dec(${"(".repeat(3000)}\nexport class A {}`, false],
  ])("%s", (_n, content, expected) => {
    expect(isExportedUnit(content)).toBe(expected);
  });
});

describe("textImportSpecifiers (what the parser's import list omits)", () => {
  const specs = (content: string): string[] => textImportSpecifiers(file("a.ts", content));

  it.each<[string, string, string[]]>([
    ["a named import", 'import { a } from "x";', ["x"]],
    ["a default and a namespace import", 'import d from "d";\nimport * as ns from "n";', ["d", "n"]],
    ["a type-only import", 'import type { T } from "zod";\nimport { type U } from "u";', ["zod", "u"]],
    ["a multi-line import", 'import {\n  a,\n  b,\n} from "multi";', ["multi"]],
    ["a side-effect import", 'import "reflect-metadata";\nimport "./polyfill";', ["reflect-metadata", "./polyfill"]],
    ["re-exports", 'export * from "./re";\nexport { X } from "./x";\nexport type { T } from "./t";', ["./re", "./x", "./t"]],
    ["require and import = require", 'const e = require("express");\nimport fs = require("fs");', ["express", "fs"]],
    ["a dynamic import with a literal", 'const m = await import("./lazy");', ["./lazy"]],
    ["a single-quoted specifier", "import x from 'single';", ["single"]],
    ["the same module twice (distinct)", 'import a from "x";\nimport b from "x";', ["x"]],
    ["imports after a line comment that mentions a glob (a `/*` in a `//` line opens no block comment)", '// matches src/*.ts\nimport a from "after";', ["after"]],
  ])("finds %s", (_n, content, expected) => {
    expect(specs(content)).toEqual(expect.arrayContaining(expected));
    expect(new Set(specs(content))).toEqual(new Set(expected));
  });

  it.each<[string, string]>([
    ["a line comment", '// import x from "commented";'],
    ["a block comment", '/*\nimport y from "block";\n*/'],
    ["prose with the word from", "// we take data from 'the-db' here"],
    ["a non-literal require", "const m = require(name);"],
    ["a non-literal dynamic import", "await import(`./x/${n}`);"],
    ["a string that is not a statement", 'const s = "import z from \\"inner\\"";'],
    ["an export that is not a re-export", 'export const x = 1;\nconst from = "y";'],
  ])("does not read %s as a specifier", (_n, content) => {
    expect(specs(content)).toEqual([]);
  });

  it("reads nothing from a non-TS/JS file, from a file with no content, or from a file over the string cap", () => {
    expect(textImportSpecifiers(file("a.py", 'import x from "y"'))).toEqual([]);
    expect(textImportSpecifiers(file("a.ts"))).toEqual([]);
    expect(textImportSpecifiers(file("big.ts", `import a from "x";\n${"x".repeat(1_000_001)}`))).toEqual([]);
  });

  it("stays linear on a hostile statement body (a very long import-like line is bounded)", () => {
    const hostile = `import ${"a, ".repeat(200_000)}\n`;
    const started = performance.now();
    expect(specs(hostile)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("envReadSites", () => {
  const roots = new Set(["packages/a", "packages/b"]);
  const files = [
    file("packages/b/src/b.ts", "const { X, Y: y } = process.env;\nconst z = process.env.Z;"),
    file("packages/a/src/a.ts", 'const a = process.env.A;\nconst k = process.env[name];\nconst o = process.env["B"];'),
    file("packages/a/src/a.test.ts", "process.env.IGNORED;"),
  ];

  it("yields literal reads (including destructuring) and dynamic reads, source files only, in path order", () => {
    const sites = [...envReadSites(files, roots)];
    expect(sites.map((s) => `${s.pkg}:${s.name}`)).toEqual(["packages/a:A", "packages/a:null", "packages/a:B", "packages/b:X", "packages/b:Y", "packages/b:Z"]);
  });

  it("is independent of the input order", () => {
    expect([...envReadSites([...files].reverse(), roots)]).toEqual([...envReadSites(files, roots)]);
  });
});

describe("creatorsOf", () => {
  it("maps each table to the packages whose non-test .sql create it, ignoring comments and tests", () => {
    const roots = new Set(["packages/a", "packages/b"]);
    const files = [
      file("packages/a/migrations/001.sql", "-- CREATE TABLE ghost (id int);\nCREATE TABLE IF NOT EXISTS public.users (id int);"),
      file("packages/b/migrations/001.sql", "create table Users (id int);\ncreate table orders (id int);"),
      file("packages/b/tests/fixture.sql", "create table fixture (id int);"),
    ];
    expect([...creatorsOf(files, roots)].map(([t, p]) => `${t}<-${[...p].sort().join(",")}`).sort()).toEqual(["orders<-packages/b", "users<-packages/a,packages/b"]);
  });
});

describe("manifestPredictsImports", () => {
  const pkg = (name: string, deps: string[]): RepoFile => ({ path: `packages/${name}/package.json`, language: "json", content: JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, "1"])) }) });
  const ws: RepoFile = { path: "package.json", language: "json", content: JSON.stringify({ name: "root", workspaces: ["packages/*"] }) };
  const src = (n: string, body: string): RepoFile => ({ path: `packages/${n}/src/x.ts`, language: "typescript", content: body });
  it.each<[string, RepoFile[], boolean]>([
    ["every owner declares it and imports it", [pkg("a", ["zod"]), src("a", 'import z from "zod";')], true],
    ["no owner declares or imports it", [pkg("a", []), src("a", "export {};")], true],
    ["a subpath import counts as an import", [pkg("a", ["zod"]), src("a", 'import z from "zod/v4";')], true],
    ["declared but not imported in the bucket", [pkg("a", ["zod"]), src("a", "export {};")], false],
    ["imported but not declared", [pkg("a", []), src("a", 'import z from "zod";')], false],
    ["one owner agrees, another does not", [pkg("a", ["zod"]), src("a", 'import z from "zod";'), pkg("b", ["zod"]), src("b", "export {};")], false],
  ])("%s", (_n, files, expected) => {
    const ctx = testContext([ws, ...files]);
    const bucket = ctx.view.sources;
    expect(manifestPredictsImports(ctx, bucket, ["zod"])).toBe(expected);
  });
  it("is false for a file no package owns (a manifest cannot predict it)", () => {
    const ctx = testContext([ws, pkg("a", ["zod"]), { path: "tools/x.ts", language: "typescript", content: 'import z from "zod";' }]);
    expect(manifestPredictsImports(ctx, ctx.view.sources.filter((f) => f.path.startsWith("tools/")), ["zod"])).toBe(false);
  });
});

describe("role helpers", () => {
  it.each<[string, string[], boolean]>([
    ["two vocabulary layers", ["domain", "adapters"], true],
    ["a lone framework route dir", ["app"], false],
    ["a lone vocabulary dir", ["domain"], false],
    ["route dirs only", ["app", "pages"], false],
    ["a route dir plus a layer", ["app", "domain"], true],
    ["non-vocabulary folders never count", ["landing", "inputs", "assets"], false],
  ])("hasLayeringEvidence: %s", (_n, roles, expected) => {
    expect(hasLayeringEvidence(new Set(roles))).toBe(expected);
  });

  it.each<[string, number, boolean]>([
    ["domain", 1, true],
    ["landing", 1, false],
    ["landing", 2, false],
    ["landing", 3, true],
  ])("isArchitecturalRole(%s, %i packages) = %s", (role, n, expected) => {
    expect(isArchitecturalRole(role, n)).toBe(expected);
  });

  it("roleCountsFor: a vocabulary name needs the package's layering, another name is decided at the role level", () => {
    const by = new Map([["p", new Set(["app"])], ["q", new Set(["domain", "adapters"])]]);
    expect(roleCountsFor("app", "p", by)).toBe(false);
    expect(roleCountsFor("domain", "q", by)).toBe(true);
    expect(roleCountsFor("landing", "p", by)).toBe(true);
  });

  it.each<[Record<string, number>, string | undefined]>([
    [{ domain: 10, bootstrap: 1 }, "domain"],
    [{ a: 5, b: 5 }, "a"],
    [{ a: 4, b: 3, c: 3 }, undefined],
    [{}, undefined],
  ])("modalCell %j -> %s (at least half, ties by key)", (counts, expected) => {
    expect(modalCell(new Map(Object.entries(counts)))?.key).toBe(expected);
  });
});
