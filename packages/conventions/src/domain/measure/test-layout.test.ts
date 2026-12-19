import { describe, expect, it } from "vitest";

import { MAX_STRING_CHARS } from "../caps.js";
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { renderClaim } from "../render-claim.js";
import { suppressVacuousItems } from "../suppress-vacuous-items.js";
import { kindOf, testLayoutModule as mod } from "./test-layout.js";
import { testContext } from "./test-context.js";

const lang = (p: string): string => (/\.tsx?$/.test(p) ? "typescript" : /\.go$/.test(p) ? "go" : /\.py$/.test(p) ? "python" : /\.php$/.test(p) ? "php" : /\.(java|kt)$/.test(p) ? "java" : "javascript");
/** A parsed file: `imports` are the parser's list; `content` is the text (default: static imports of `imports`). */
const f = (path: string, imports: string[] = [], content?: string): RepoFile => ({
  path,
  language: lang(path),
  content: content ?? imports.map((s) => `import x from "${s}";`).join("\n"),
  analysis: { units: [], imports: imports.map((s) => ({ importedName: "x", fromModule: s, usedBy: [] })) },
});
const unparsed = (path: string, content = "const a = ;"): RepoFile => ({ path, language: lang(path), content });
const run = (files: RepoFile[]): MeasuredItem[] => mod.measure(testContext(files));
const get = (files: RepoFile[], id: string): MeasuredItem | undefined => run(files).find((i) => i.id === id);
const nm = (i: MeasuredItem | undefined): [number, number] | undefined => (i ? [i.numerator, i.denominator] : undefined);

describe("test:files-using-framework", () => {
  const files = [
    f("src/a.test.ts", ["vitest", "node:fs"]),
    f("src/b.test.ts", ["vitest/config"]),
    f("src/c.spec.ts", ["@jest/globals"]),
    f("src/d.test.tsx", ["@testing-library/react", "vitest"]),
    f("src/e.test.ts", ["./local"]),
  ];

  it.each([
    ["vitest, including a subpath", "vitest", [3, 5]],
    ["jest via @jest/globals", "jest", [1, 5]],
    ["a testing-library scope", "@testing-library/*", [1, 5]],
    ["a catalogue framework nobody imports is no item", "mocha", undefined],
  ])("%s", (_n, name, expected) => {
    expect(nm(get(files, `test:files-using-framework:${name}`))).toEqual(expected);
  });

  it("lists the importing files as examples", () => {
    expect(get(files, "test:files-using-framework:jest")?.examples).toEqual(["src/c.spec.ts"]);
  });

  it.each([
    ["a side-effect import", `import "vitest";`, true],
    ["a require call", `const { test } = require("vitest");`, true],
    ["a re-export", `export * from "vitest";`, true],
    ["a name only in a comment", `// import "vitest"`, false],
    ["a lookalike package", `import "vitest-fake";`, false],
  ])("reads the specifier from text: %s", (_n, content, hit) => {
    const file = f("src/x.test.ts", [], content);
    expect(get([file, f("src/y.test.ts", ["vitest"])], "test:files-using-framework:vitest")?.numerator).toBe(hit ? 2 : 1);
  });

  it("reads Go, Python, PHP and Java/Kotlin imports from the parser's list, each only for its own language", () => {
    const all = [
      f("pkg/a_test.go", ["testing"]),
      f("tests/test_a.py", ["pytest"]),
      f("tests/test_b.py", ["unittest.mock"]),
      f("tests/FooTest.php", ["PHPUnit\\Framework\\TestCase"]),
      f("src/test/FooTest.java", ["org.junit.jupiter.api.Test"]),
      f("src/c.test.ts", ["testing", "pytest", "org.junit"]),
    ];
    const got = Object.fromEntries(run(all).filter((i) => i.id.startsWith("test:files-using-framework:")).map((i) => [i.id.split(":")[2], i.numerator]));
    expect(got).toEqual({ testing: 1, pytest: 1, unittest: 1, phpunit: 1, junit: 1 });
  });

  it("excludes a parse-failed test file and an oversized one from M instead of counting a non-match", () => {
    const base = [f("a.test.ts", ["vitest"]), f("b.test.ts", ["vitest"]), f("c.test.ts", ["vitest"])];
    expect(nm(get([...base, unparsed("d.test.ts")], "test:files-using-framework:vitest"))).toEqual([3, 3]);
    const big = { ...f("e.test.ts", ["vitest"]), content: `import "vitest";${" ".repeat(MAX_STRING_CHARS)}` };
    expect(nm(get([...base, big], "test:files-using-framework:vitest"))).toEqual([3, 3]);
  });

  it("does not count fixtures, mocks, snapshots, test-support helpers or plain helpers under test/ as test files", () => {
    const noise = ["test/fixtures/x.test.ts", "src/__mocks__/m.test.ts", "src/testing/t.test.ts", "src/fake-clock.test.ts", "test/helpers/util.ts", "src/test-support.test.ts"].map((p) => f(p, ["vitest"]));
    expect(get([...noise, f("src/real.test.ts", ["vitest"])], "test:files-using-framework:vitest")).toMatchObject({ numerator: 1, denominator: 1 });
  });

  it("counts a file under __tests__ whatever its name", () => {
    expect(nm(get([f("src/__tests__/x.js", ["jest"])], "test:files-using-framework:jest"))).toEqual([1, 1]);
  });
});

describe("test:kind-by-name", () => {
  it.each([
    ["src/a.test.ts", "unit"],
    ["src/a.integration.test.ts", "integration"],
    ["test/integration/a.test.ts", "integration"],
    ["src/e2e/a.spec.ts", "e2e"],
    ["src/a.e2e.spec.ts", "e2e"],
    ["src/laws/a.test.ts", "property"],
    ["src/a.property.test.ts", "property"],
    ["src/a.contract.test.ts", "contract"],
    ["pkg/store_integration_test.go", "integration"],
    ["src/a.e2e.integration.test.ts", "e2e"],
    ["src/integration-service.test.ts", "unit"],
    ["src/integrationist/a.test.ts", "unit"],
  ])("%s is %s", (path, kind) => {
    expect(kindOf(path)).toBe(kind);
  });

  it("partitions the test files and lists kinds with no file as no item", () => {
    const files = ["a.test.ts", "b.test.ts", "c.integration.test.ts", "d.e2e.test.ts", "e.test.ts"].map((p) => f(p));
    const items = run(files).filter((i) => i.id.startsWith("test:kind-by-name:"));
    expect(items.map((i) => [i.id, i.numerator, i.denominator])).toEqual([
      ["test:kind-by-name:e2e", 1, 5],
      ["test:kind-by-name:integration", 1, 5],
      ["test:kind-by-name:unit", 3, 5],
    ]);
    expect(items.reduce((n, i) => n + i.numerator, 0)).toBe(5);
  });

  it("counts a parse-failed test file: kind is read from the name alone", () => {
    expect(nm(get([unparsed("a.test.ts"), f("b.test.ts")], "test:kind-by-name:unit"))).toEqual([2, 2]);
  });
});

describe("test:sources-with-colocated-test", () => {
  const ex = (files: RepoFile[]): [number, number] | undefined => nm(get(files, "test:sources-with-colocated-test"));

  it.each([
    ["ts source with a test of the same stem", [f("src/a.ts"), f("src/a.test.ts"), f("src/b.ts")], [1, 2]],
    ["any ts/js extension pairing and spec", [f("src/a.ts"), f("src/a.spec.tsx")], [1, 1]],
    ["a dotted stem", [f("src/a.config.ts"), f("src/a.config.test.ts"), f("src/a.ts")], [1, 2]],
    ["Go _test.go", [f("pkg/x.go"), f("pkg/x_test.go"), f("pkg/y.go")], [1, 2]],
    ["Python test_ prefix and _test suffix", [f("p/a.py"), f("p/test_a.py"), f("p/b.py"), f("p/b_test.py"), f("p/c.py")], [2, 3]],
    ["Java Test suffix", [f("src/Foo.java"), f("src/FooTest.java"), f("src/Bar.java")], [1, 2]],
    ["a test in another directory is not beside", [f("src/a.ts"), f("test/a.test.ts"), f("src/b.ts")], [0, 2]],
    ["a test of another language family is not beside", [f("src/a.ts"), f("src/a_test.go")], [0, 1]],
    ["index and declaration files are not sources here", [f("src/index.ts"), f("src/types.d.ts"), f("src/a.ts"), f("src/a.test.ts")], [1, 1]],
    ["test-support files are not sources", [f("src/test-support.ts"), f("src/fake-a.ts"), f("src/a.ts"), f("src/a.test.ts")], [1, 1]],
  ])("%s", (_n, files, expected) => {
    expect(ex(files)).toEqual(expected);
  });

  it("excludes a parse-failed source from M and lists sources lacking a test as examples", () => {
    const files = [f("src/a.ts"), f("src/a.test.ts"), f("src/b.ts"), unparsed("src/c.ts")];
    const r = get(files, "test:sources-with-colocated-test");
    expect([r?.numerator, r?.denominator]).toEqual([1, 2]);
    expect(r?.examples).toEqual(["src/b.ts"]);
  });

  it("gives no item when the repo has no test file or no source", () => {
    expect(run([f("src/a.ts")])).toEqual([]);
    expect(get([f("a.test.ts")], "test:sources-with-colocated-test")).toBeUndefined();
  });
});

describe("module behaviour", () => {
  const corpus = (): RepoFile[] => [
    f("packages/a/package.json", [], `{"name":"a"}`),
    f("packages/a/src/x.ts"),
    f("packages/a/src/x.test.ts", ["vitest"]),
    f("packages/a/src/y.ts"),
    f("packages/a/src/y.integration.test.ts", ["vitest", "supertest"]),
    f("packages/a/src/z.ts"),
    f("packages/a/src/e2e/z.spec.ts", ["@playwright/test"]),
  ];

  it("is order independent", () => {
    expect(run([...corpus()].reverse())).toEqual(run(corpus()));
  });

  it("matches a brute-force recount of the same fixture", () => {
    const files = corpus();
    const tests = files.filter((x) => /\.(test|spec)\.ts$/.test(x.path));
    const sources = files.filter((x) => /src\/[xyz]\.ts$/.test(x.path));
    const colocated = sources.filter((s) => tests.some((t) => t.path.replace(/\.(test|spec)\.ts$/, "") === s.path.replace(/\.ts$/, "")));
    expect(nm(get(files, "test:sources-with-colocated-test"))).toEqual([colocated.length, sources.length]);
    expect(nm(get(files, "test:files-using-framework:vitest"))).toEqual([tests.filter((t) => t.content!.includes('"vitest"')).length, tests.length]);
    expect(nm(get(files, "test:kind-by-name:integration"))).toEqual([tests.filter((t) => t.path.includes(".integration.")).length, tests.length]);
  });

  it("stays inside maxItems and sorts its ids", () => {
    const items = run(corpus());
    expect(items.length).toBeLessThanOrEqual(mod.maxItems);
    expect(items.map((i) => i.id)).toEqual([...items.map((i) => i.id)].sort());
  });

  it("does not throw on a very long line, a hostile name or no files", () => {
    const hostile = f("src/<script>'\"${x}.test.ts", [], `import "vitest"; ${"a".repeat(MAX_STRING_CHARS / 2)}`);
    expect(() => run([hostile, f("src/" + "q".repeat(10_000) + ".test.ts")])).not.toThrow();
    expect(run([])).toEqual([]);
  });

  it("templates render every emitted id", () => {
    const files = [...corpus(), f("tests/test_a.py", ["pytest"]), f("pkg/a_test.go", ["testing"])]; // 5 test files, vitest in 2 of 5
    const sentences = run(files).map((i) => renderClaim({ kind: "measured", item: i }, mod.templates)?.text);
    expect(sentences.every((s) => s !== undefined)).toBe(true);
    expect(sentences).toContain("Some test files import 'vitest' (a test framework) (2 of 5).");
  });
});

describe("rendering and vacuity", () => {
  const item = (id: string, n: number, m: number): MeasuredItem => ({ id, label: id, numerator: n, denominator: m, examples: [] });
  const render = (i: MeasuredItem): string | undefined => renderClaim({ kind: "measured", item: i }, mod.templates)?.text;

  it.each([
    [item("test:files-using-framework:vitest", 9, 10), "Most test files import 'vitest' (a test framework) (9 of 10)."],
    [item("test:files-using-framework:@testing-library/*", 1, 10), "1 of 10 test files import '@testing-library/*' (a test framework)."],
    [item("test:kind-by-name:e2e", 3, 10), "Some test files are named or placed as e2e tests (by a marker in the file name or directory) (3 of 10)."],
    [item("test:kind-by-name:unit", 10, 10), "All test files have no integration, e2e, contract or property marker in their file name or directory (so they are unit tests by default) (10 of 10)."],
    [item("test:sources-with-colocated-test", 7, 10), "Most source files other than index files have a test file of the same name beside them (7 of 10)."],
  ])("renders %#", (i, text) => {
    expect(render(i)).toBe(text);
  });

  it("suppresses a tiny sample through the shared vacuity rules", () => {
    const subject = { kind: "measured" as const, item: item("test:kind-by-name:unit", 2, 2) };
    expect(suppressVacuousItems([subject], { packages: 1, templates: mod.templates }).suppressed).toHaveLength(1);
    const big = { kind: "measured" as const, item: item("test:kind-by-name:unit", 6, 6) };
    expect(suppressVacuousItems([big], { packages: 1, templates: mod.templates }).kept).toHaveLength(1);
  });

  it("marks framework claims non-discoverable and name-based claims discoverable", () => {
    const nd = (i: MeasuredItem): boolean | undefined => renderClaim({ kind: "measured", item: i }, mod.templates)?.nonDiscoverable;
    expect(nd(item("test:files-using-framework:vitest", 5, 5))).toBe(true);
    expect(nd(item("test:kind-by-name:unit", 5, 5))).toBe(false);
    expect(nd(item("test:sources-with-colocated-test", 5, 5))).toBe(false);
  });
});

describe("comment-stripper robustness", () => {
  it("still counts a framework import the text scan loses after a block-comment opener inside a line comment", () => {
    const file = f("src/a.test.ts", ["vitest"], `// glob: src/**, excluded\nimport { it } from "vitest";\n/* later */`);
    expect(nm(get([file], "test:files-using-framework:vitest"))).toEqual([1, 1]);
  });
});

describe("discoverable: the manifests of the importing packages declare the framework (FLAG-2)", () => {
  const pkg = (dir: string, dev: string[] = []): RepoFile => ({ path: `${dir}/package.json`, language: "json", content: JSON.stringify({ name: dir, devDependencies: Object.fromEntries(dev.map((d) => [d, "1"])) }) });
  const flag = (files: RepoFile[], name = "vitest"): boolean | undefined => get(files, `test:files-using-framework:${name}`)?.discoverable;

  it.each<[string, RepoFile[], boolean | undefined]>([
    ["every importing package declares it", [pkg("packages/a", ["vitest"]), pkg("packages/b"), f("packages/a/x.test.ts", ["vitest"]), f("packages/a/y.test.ts", ["vitest/config"]), f("packages/b/z.test.ts", ["./z"])], true],
    ["a declaring package with a test file that does not import it still counts", [pkg("packages/a", ["vitest"]), f("packages/a/x.test.ts", ["vitest"]), f("packages/a/y.test.ts", ["./y"])], true],
    ["an importing package that does not declare it", [pkg("packages/a"), f("packages/a/x.test.ts", ["vitest"])], undefined],
    ["one importer undeclared among declared ones", [pkg("packages/a", ["vitest"]), pkg("packages/b"), f("packages/a/x.test.ts", ["vitest"]), f("packages/b/y.test.ts", ["vitest"])], undefined],
    ["an importing test file no package owns", [pkg("packages/a", ["vitest"]), f("packages/a/x.test.ts", ["vitest"]), f("tools/t.test.ts", ["vitest"])], undefined],
  ])("%s", (_n, files, want) => {
    expect(flag(files)).toBe(want);
  });

  it("matches a scope prefix and reads a Python manifest; a Go standard-library `testing` import is never predicted", () => {
    expect(flag([pkg("packages/a", ["@testing-library/react"]), f("packages/a/x.test.tsx", ["@testing-library/react"])], "@testing-library/*")).toBe(true);
    const py = (toml: string): RepoFile[] => [{ path: "svc/pyproject.toml", language: "toml", content: toml }, f("svc/tests/test_a.py", ["pytest"])];
    expect(flag(py('dependencies = ["pytest>=8"]'), "pytest")).toBe(true);
    expect(flag(py("dependencies = []"), "pytest")).toBeUndefined();
    expect(flag([{ path: "go.mod", language: "go", content: "module x\ntesting" }, f("a_test.go", ["testing"])], "testing")).toBeUndefined();
  });
});
