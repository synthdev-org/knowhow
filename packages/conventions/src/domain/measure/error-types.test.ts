import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { errorTypesModule } from "./error-types.js";
import { findTemplate } from "./module.js";
import { testContext } from "./test-context.js";

const pkg = (name: string): RepoFile => ({ path: `packages/${name}/package.json`, language: "json", content: `{"name":"${name}"}` });
const cls = (path: string, decls: [string, string][], parsed = true): RepoFile => ({
  path,
  language: "typescript",
  content: decls.map(([n, b]) => `export class ${n} extends ${b} {}`).join("\n"),
  ...(parsed ? { analysis: { imports: [], units: decls.map(([name, base]) => ({ content: `export class ${name} extends ${base} {}`, symbol: { kind: "class" as const, name, qualifiedName: `${path}#${name}`, localCalls: [] } })) } } : {}),
});
const src = (path: string, content: string, parsed = true): RepoFile => ({ path, language: "typescript", content, ...(parsed ? { analysis: { imports: [], units: [] } } : {}) });
const run = (files: RepoFile[]) => errorTypesModule.measure(testContext([pkg("a"), pkg("b"), pkg("c"), ...files]));
const get = (files: RepoFile[], id: string) => run(files).find((i) => i.id === id);
const nd = (i?: { numerator: number; denominator: number }) => i && [i.numerator, i.denominator];

describe("error classes", () => {
  const files = [
    cls("packages/a/src/errors.ts", [["AppError", "Error"], ["NotFoundError", "AppError"], ["Odd", "NotFoundError"]]),
    cls("packages/b/src/http.ts", [["HttpFailure", "ExternalError"], ["Plain", "Base"]]),
    cls("packages/c/src/x.ts", [["Q", "Foo"]]),
  ];
  it.each<[string, [number, number]]>([
    ["errors:error-classes-in-errors-files", [3, 4]], // Odd is transitive through NotFoundError; Plain and Q are not errors
    ["errors:error-classes-with-repo-base", [2, 4]], // NotFoundError, Odd; HttpFailure's base is external
    ["errors:packages-declaring-error-classes", [2, 3]],
  ])("%s", (id, expected) => expect(nd(get(files, id))).toEqual(expected));

  it("is independent of file order and ignores a parse-failed file, tests and unsupported languages", () => {
    const extra = [cls("packages/c/src/bad.ts", [["XError", "Error"]], false), cls("packages/c/src/e.test.ts", [["TError", "Error"]]), { ...cls("packages/c/src/e.py", [["PError", "Exception"]]) }];
    expect(run([...files, ...extra])).toEqual(run([...files].reverse()));
  });
  it("gives no error item when nothing extends an error, and a self-named base never counts as repo base", () => {
    expect(get([cls("packages/a/src/x.ts", [["Foo", "Bar"]])], "errors:error-classes-with-repo-base")).toBeUndefined();
    expect(nd(get([cls("packages/a/src/errors.ts", [["Error", "Error"]])], "errors:error-classes-with-repo-base"))).toEqual([0, 1]);
  });
  it("survives a hostile class and base name", () => {
    const evil = cls("packages/a/src/errors.ts", [["<script>'; DROP", "Error"]]);
    expect(nd(get([evil], "errors:error-classes-in-errors-files"))).toEqual([1, 1]);
  });
});

describe("resilience", () => {
  const io = (n: number, timed: number, body = "await fetch(u);"): RepoFile[] =>
    Array.from({ length: n }, (_, i) => src(`packages/a/src/io${i}.ts`, i < timed ? `${body}\nconst t = { signal: AbortSignal.timeout(5) };` : body));
  it("counts I/O files referencing a timeout", () => expect(nd(get(io(6, 2), "resilience:io-files-referencing-timeout"))).toEqual([2, 6]));
  it("gives no item under 5 I/O files", () => expect(get(io(4, 2), "resilience:io-files-referencing-timeout")).toBeUndefined());
  it("does not take setTimeout as a call timeout", () => expect(nd(get(io(5, 0, "await fetch(u);\nsetTimeout(f, 1);"), "resilience:io-files-referencing-timeout"))).toEqual([0, 5]));
  it("counts .query( only in a file importing a database library, not URL .query", () => {
    const db = (i: number, imp: string) => ({ ...src(`packages/a/src/d${i}.ts`, `${imp}\nawait db.query(q);`), analysis: { imports: [], units: [] } });
    const dbs = [0, 1, 2, 3, 4].map((i) => db(i, 'import { Pool } from "pg";'));
    const url = [5, 6].map((i) => db(i, "const u = req.query(x);"));
    expect(nd(get([...dbs, ...url], "resilience:io-files-referencing-timeout"))).toEqual([0, 5]);
  });
  it("excludes test, sensitive and parse-failed files and survives an over-long line", () => {
    const noise = [src("packages/a/src/x.test.ts", "fetch(u)"), src("packages/a/.env.ts", "fetch(u)"), src("packages/a/src/f.ts", "fetch(u)", false), src("packages/a/src/long.ts", `fetch(u)${"x".repeat(100_000)}`)];
    expect(nd(get([...io(5, 5), ...noise], "resilience:io-files-referencing-timeout"))).toEqual([5, 5]);
  });
  it("network item leaves database-only files out", () => {
    const dbOnly = Array.from({ length: 5 }, (_, i) => src(`packages/a/src/d${i}.ts`, 'import pg from "pg";\npg.query(q);'));
    expect(get([...io(5, 1), ...dbOnly], "resilience:network-files-referencing-timeout")?.denominator).toBe(5);
  });
});

// C12 (agent-assessed 2026-12-19; owner may overrule): the I/O population is package-owned source (a root tool or law script is not a module that calls
// a port), and a sibling item measures the closest deterministic proxy for rule 12: files that import another workspace package.
describe("resilience scope (C12)", () => {
  const io = (dir: string, n: number, timed: number): RepoFile[] => Array.from({ length: n }, (_, i) => src(`${dir}/io${i}.ts`, i < timed ? "await fetch(u);\nconst s = AbortSignal.timeout(5);" : "await fetch(u);"));
  it.each<[string, RepoFile[], [number, number] | undefined]>([
    ["files owned by a package are the population", io("packages/a/src", 6, 2), [2, 6]],
    ["root tool and law files owned by no package are left out", [...io("packages/a/src", 5, 1), ...io("tools", 6, 6), ...io("laws", 3, 3)], [1, 5]],
    ["only unowned files give no item", io("tools", 8, 8), undefined],
  ])("%s", (_n, files, expected) => {
    expect(nd(get(files, "resilience:io-files-referencing-timeout"))).toEqual(expected);
    expect(nd(get(files, "resilience:network-files-referencing-timeout"))).toEqual(expected);
  });
  it("says the population is in packages", () => {
    for (const id of ["resilience:io-files-referencing-timeout", "resilience:network-files-referencing-timeout"]) expect(String(findTemplate(errorTypesModule.templates, id)!.template.subject)).toContain("in packages");
  });
});

describe("cross-package callers (C12)", () => {
  const withImports = (path: string, content: string, specs: string[]): RepoFile => ({ path, language: "typescript", content, analysis: { units: [], imports: specs.map((s) => ({ importedName: "x", fromModule: s, usedBy: [] })) } });
  const callers = (n: number, safe: number, spec = "@x/b"): RepoFile[] =>
    Array.from({ length: n }, (_, i) => withImports(`packages/a/src/c${i}.ts`, i < safe ? `import { x } from "${spec}";\nawait retry(() => x());` : `import { x } from "${spec}";\nx();`, [spec]));
  const pkgs = [{ ...pkg("a") }, { path: "packages/b/package.json", language: "json", content: '{"name":"@x/b"}' } as RepoFile];
  const cross = (files: RepoFile[]) => errorTypesModule.measure(testContext([pkg("c"), ...pkgs, ...files])).find((i) => i.id === "resilience:cross-package-callers-referencing-timeout");
  it.each<[string, RepoFile[], [number, number] | undefined]>([
    ["counts retry, timeout, backoff and abort references among callers of another package", callers(6, 3), [3, 6]],
    ["a file importing only a third-party module is not a cross-package caller", callers(6, 3, "lodash"), undefined],
    ["under 5 callers gives no item", callers(4, 2), undefined],
    ["a test file is not counted", [...callers(5, 0), withImports("packages/a/src/x.test.ts", 'import { x } from "@x/b"; retry(x)', ["@x/b"])], [0, 5]],
  ])("%s", (_n, files, expected) => expect(nd(cross(files))).toEqual(expected));
  it("its sentence claims a reference, not error handling", () => {
    const t = findTemplate(errorTypesModule.templates, "resilience:cross-package-callers-referencing-timeout")!.template;
    expect(`${String(t.subject)} ${String(t.rest)}`).toMatch(/import another workspace package.*reference/);
    expect(`${String(t.subject)} ${String(t.rest)}`).not.toMatch(/handle/i);
  });
});

describe("templates", () => {
  it("every emitted item id has a template", () => {
    const files = [cls("packages/a/src/errors.ts", [["AError", "Error"]]), ...Array.from({ length: 5 }, (_, i) => src(`packages/a/src/i${i}.ts`, "fetch(u)"))];
    for (const i of run(files)) expect(findTemplate(errorTypesModule.templates, i.id)).toBeDefined();
  });
});

describe("call detection", () => {
  it.each<[string, string, boolean]>([
    ["await call", "const r = await fetch(u);", true],
    ["method declaration", "  private async fetch(req: R) {", false],
    ["interface signature", "  fetch(outcome: string): void;", false],
    ["member call", "this.fetch(u);", false],
    ["axios", "axios.get(u)", true],
    ["https.get", "https.get(u, cb)", true],
  ])("%s", (_n, body, counted) => {
    const files = Array.from({ length: 5 }, (_, i) => src(`packages/a/src/n${i}.ts`, body));
    expect(get(files, "resilience:network-files-referencing-timeout") !== undefined).toBe(counted);
  });
});

// Reviewer A 2026-12-19 (agent-assessed; owner may overrule): a database call made through a repo wrapper (knowhow's tenant-scoped client, 51 of
// 55 `.query(` files) is invisible to this item, so its sentence may not say "database calls" without the library-import qualifier.
describe("scope wording", () => {
  it("the io-timeout sentence names the database-library qualifier, not bare 'database calls'", () => {
    const t = findTemplate(errorTypesModule.templates, "resilience:io-files-referencing-timeout")!.template;
    expect(String(t.subject)).toContain("import a database library");
    expect(String(t.subject)).not.toMatch(/network or database calls/);
  });
});
