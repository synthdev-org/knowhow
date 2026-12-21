import type { CodeFileAnalysis } from "@knowhow/code-analysis";
import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { extractFrameworks, type FrameworkProbe } from "../extract-frameworks.js";
import { findTemplate } from "./module.js";
import { onlyReexports, packageTopologyModule } from "./package-topology.js";
import { testContext } from "./test-context.js";

const manifest = (root: string, name: string, extra: Record<string, unknown> = {}): RepoFile => ({ path: `${root}/package.json`, language: "json", content: JSON.stringify({ name, ...extra }) });
const src = (path: string, content: string, specs: string[] = []): RepoFile => ({
  path,
  language: "typescript",
  content,
  analysis: { units: [], imports: specs.map((s) => ({ importedName: "x", fromModule: s, usedBy: [] })) } as CodeFileAnalysis,
});
const measure = (files: RepoFile[]) => Object.fromEntries(packageTopologyModule.measure(testContext(files)).map((i) => [i.id, i]));

// k: imported by a, b, c and imports nothing. a and b declare their dependencies (b misses a), c declares none.
const REPO: RepoFile[] = [
  manifest("packages/k", "@acme/k", { types: "src/index.ts" }),
  manifest("packages/a", "@acme/a", { main: "src/index.ts", dependencies: { "@acme/k": "workspace:*" } }),
  manifest("packages/b", "@acme/b", { exports: { ".": "./src/index.ts" }, dependencies: { "@acme/k": "workspace:*" } }),
  manifest("packages/c", "@acme/c"),
  src("packages/k/src/index.ts", 'export * from "./x";\nexport type { T } from "./t";'),
  src("packages/a/src/index.ts", 'import { k } from "@acme/k";\nexport const a = k;', ["@acme/k"]),
  src("packages/b/src/index.ts", "export const b = 1;", ["@acme/k", "@acme/a"]),
  src("packages/c/src/index.ts", "// nothing\n", ["@acme/k"]),
];

describe("package-topology measure", () => {
  it("counts declared pairs, declared entries, barrel entries and leaf kernels with their N of M", () => {
    const m = measure(REPO);
    expect(m["monorepo:imports-declared-in-manifest"]).toMatchObject({ numerator: 2, denominator: 4, examples: ["packages/a -> packages/k", "packages/b -> packages/k"] });
    expect(m["monorepo:packages-with-declared-entry"]).toMatchObject({ numerator: 3, denominator: 4, examples: ["packages/a", "packages/b", "packages/k"] });
    expect(m["barrel:entry-files-with-only-reexports"]).toMatchObject({ numerator: 1, denominator: 4, examples: ["packages/k/src/index.ts"] });
    expect(m["kernel:leaf-packages-with-high-fan-in"]).toMatchObject({ numerator: 1, denominator: 4, examples: ["packages/k (fan-in 3, fan-out 0)"] });
  });

  it("matches a brute-force recount of the same fixture", () => {
    const names = new Map(REPO.filter((f) => f.path.endsWith("package.json")).map((f) => [f.path.replace("/package.json", ""), JSON.parse(f.content!) as { name: string; dependencies?: Record<string, string> }]));
    const pairs = new Set<string>();
    for (const f of REPO.filter((x) => x.analysis)) for (const imp of f.analysis!.imports) {
      const to = [...names].find(([, p]) => p.name === imp.fromModule)?.[0];
      if (to) pairs.add(`${f.path.split("/src/")[0]}|${to}`);
    }
    const declared = [...pairs].filter((p) => { const [from, to] = p.split("|"); return names.get(from!)!.dependencies?.[names.get(to!)!.name] !== undefined; });
    const m = measure(REPO)["monorepo:imports-declared-in-manifest"]!;
    expect([m.numerator, m.denominator]).toEqual([declared.length, pairs.size]);
  });

  it("gives the same items whatever the file order", () => {
    expect(packageTopologyModule.measure(testContext([...REPO].reverse()))).toEqual(packageTopologyModule.measure(testContext(REPO)));
  });

  it("excludes a parse-failed entry file from the barrel population rather than counting a non-match", () => {
    const failed = REPO.map((f) => (f.path === "packages/b/src/index.ts" ? { path: f.path, language: "typescript", content: f.content } : f));
    expect(measure(failed)["barrel:entry-files-with-only-reexports"]).toMatchObject({ numerator: 1, denominator: 3 });
  });

  it("emits no barrel item when no package entry file exists", () => {
    expect(measure(REPO.filter((f) => !f.path.includes("/src/")))["barrel:entry-files-with-only-reexports"]).toBeUndefined();
  });

  it("emits no item at all for a repository with no npm manifests", () => {
    expect(packageTopologyModule.measure(testContext([src("main.go", "package main")]))).toEqual([]);
  });

  it("ignores test files when counting import pairs and fan-in", () => {
    const withTest = [...REPO, src("packages/c/src/x.test.ts", "", ["@acme/b"])];
    expect(measure(withTest)["monorepo:imports-declared-in-manifest"]!.denominator).toBe(4);
  });

  it("does not call a package with fan-in 3 and fan-out 2 a leaf", () => {
    const files = [...REPO, manifest("packages/d", "@acme/d"), src("packages/d/src/index.ts", "export const d = 1;"), src("packages/k/src/y.ts", "export const y = 1;", ["@acme/d", "@acme/a"])];
    expect(measure(files)["kernel:leaf-packages-with-high-fan-in"]).toMatchObject({ numerator: 0 });
  });

  it("survives a hostile package name and a very long line without throwing", () => {
    const evil = [manifest("packages/e", "@acme/'; DROP --\n<script>"), src("packages/e/src/index.ts", `export const x = "${"a".repeat(200_000)}";`)];
    expect(() => packageTopologyModule.measure(testContext([...REPO, ...evil]))).not.toThrow();
  });
});

describe("onlyReexports", () => {
  it.each([
    ['export * from "./a";', true],
    ["export * from './a'\nexport { b, c } from './b'\n", true],
    ['export * as ns from "./a";', true],
    ['// c\n/* d */ export type { T } from "./t"; // trailing', true],
    ['export type { T };', true],
    ['export * from "./a";\nexport const x = 1;', false],
    ['import { a } from "./a";\nexport { a };', false],
    ["export default function f() {}", false],
    ["", false],
    ["// only a comment", false],
    ['export * from "./a";\n/* unterminated', true],
    ['const s = "export * from \'./a\'";', false],
  ])("%j is only re-exports: %s", (text, expected) => {
    expect(onlyReexports(text)).toBe(expected);
  });
});

describe("package-topology templates and probe", () => {
  it("has exactly one template per item id and a presence floor on the kernel item", () => {
    for (const id of ["monorepo:imports-declared-in-manifest", "monorepo:packages-with-declared-entry", "barrel:entry-files-with-only-reexports", "kernel:leaf-packages-with-high-fan-in"]) expect(findTemplate(packageTopologyModule.templates, id)).toBeDefined();
    expect(findTemplate(packageTopologyModule.templates, "kernel:leaf-packages-with-high-fan-in")!.template.presenceFloor).toBe(1);
    expect(packageTopologyModule.templates.every((t) => t.packageScoped === true)).toBe(true);
  });

  const probes: FrameworkProbe[] = [...(packageTopologyModule.frameworkProbes ?? [])];
  const found = (files: { path: string; content?: string }[]) => extractFrameworks(files.map((f) => ({ path: f.path, language: "", ...(f.content === undefined ? {} : { content: f.content }) })) as never, probes).frameworks.filter((f) => f.kind === "workspace");
  it.each([
    [[{ path: "pnpm-workspace.yaml" }], "pnpm-workspace"],
    [[{ path: "package.json", content: '{"workspaces":["a/*"]}' }], "npm-workspaces"],
    [[{ path: "go.work" }], "go-work"],
    [[{ path: "turbo.json" }], "turbo"],
    [[{ path: "Cargo.toml", content: "[workspace]\nmembers=[]" }], "cargo-workspace"],
  ])("reports the workspace tool with its proof path only: %j", (files, name) => {
    expect(found(files)).toEqual([{ kind: "workspace", name, proofPath: files[0]!.path }]);
  });
  it("reports nothing for a plain package", () => {
    expect(found([{ path: "package.json", content: '{"name":"x"}' }, { path: "Cargo.toml", content: "[package]" }])).toEqual([]);
  });
});

describe("declared-entry template discoverability (FLAG-7)", () => {
  it.each<[string, boolean]>([
    ["monorepo:packages-with-declared-entry", false], // read only from package.json fields, which are tree files
    ["monorepo:imports-declared-in-manifest", true], // imports against manifests is content aggregation
    ["barrel:entry-files-with-only-reexports", true],
    ["kernel:leaf-packages-with-high-fan-in", true],
  ])("%s has nonDiscoverable=%s", (id, want) => expect(findTemplate(packageTopologyModule.templates, id)!.template.nonDiscoverable).toBe(want));
});
