import type { CodeFileAnalysis } from "@knowhow/code-analysis";
import { describe, expect, it } from "vitest";

import type { RepoFile } from "./dtos.js";
import { packageRootsFrom } from "./layering.js";
import { classifyPackageImports, computePackageGraph, measureImportBoundary, packageEdgesFrom, workspacePackagesFrom } from "./workspace-packages.js";

const manifest = (root: string, name: string, extra: Record<string, unknown> = {}): RepoFile => ({
  path: root === "." ? "package.json" : `${root}/package.json`,
  language: "json",
  content: JSON.stringify({ name, ...extra }),
});
const src = (path: string, ...specs: string[]): RepoFile => ({
  path,
  language: "typescript",
  analysis: { units: [], imports: specs.map((s) => ({ importedName: "x", fromModule: s, usedBy: [] })) } as CodeFileAnalysis,
});

const FILES: RepoFile[] = [
  manifest("packages/a", "@acme/a", { main: "src/index.ts" }),
  manifest("packages/b", "@acme/b", { exports: { ".": "./src/index.ts", "./sub": "./src/sub.ts" } }),
  manifest("packages/b-extra", "@acme/b-extra"),
  manifest("apps/web", "web"),
];
const ROOTS = packageRootsFrom(FILES.map((f) => f.path));
const classify = (...extra: RepoFile[]) => classifyPackageImports([...FILES, ...extra], ROOTS, workspacePackagesFrom(FILES));

describe("workspacePackagesFrom", () => {
  it("reads names, entries and exported subpaths from manifests and ignores malformed ones", () => {
    const pkgs = workspacePackagesFrom([...FILES, { path: "bad/package.json", language: "json", content: "{" }, { path: "noname/package.json", language: "json", content: "{}" }]);
    expect(pkgs.map((p) => p.name)).toEqual(["web", "@acme/a", "@acme/b-extra", "@acme/b"]);
    expect(pkgs.find((p) => p.name === "@acme/b")).toMatchObject({ root: "packages/b", exportedSubpaths: ["./sub"] });
    expect(pkgs.find((p) => p.name === "@acme/a")!.entryStems).toContain("packages/a/src/index");
  });

  it("collects declared dependency names from all four blocks (distinct, sorted) and notes the workspace protocol", () => {
    const [p] = workspacePackagesFrom([manifest("packages/x", "@acme/x", { dependencies: { zod: "^3", "@acme/a": "workspace:*" }, devDependencies: { vitest: "1", zod: "^3" }, peerDependencies: { react: "18" }, optionalDependencies: { fsevents: "2" } })]);
    expect(p).toMatchObject({ dependencies: ["@acme/a", "fsevents", "react", "vitest", "zod"], hasWorkspaceProtocol: true });
  });

  it.each<[string, Record<string, unknown>]>([
    ["no blocks", {}],
    ["blocks that are not objects", { dependencies: ["zod"], devDependencies: "x", peerDependencies: null }],
  ])("reads no dependencies and no workspace protocol from %s", (_n, extra) => {
    expect(workspacePackagesFrom([manifest("packages/x", "@acme/x", extra)])[0]).toMatchObject({ dependencies: [], hasWorkspaceProtocol: false });
  });

  it("does not take a plain range for the workspace protocol", () => {
    expect(workspacePackagesFrom([manifest("packages/x", "@acme/x", { dependencies: { a: "^1", b: "file:../b" } })])[0]!.hasWorkspaceProtocol).toBe(false);
  });
});

describe("classifyPackageImports (A3: bare workspace specifiers resolve through manifest names)", () => {
  it("resolves `@scope/pkg` to the package root, which the per-file resolver could not", () => {
    const r = classify(src("apps/web/src/main.ts", "@acme/a", "react", "node:fs"));
    expect(r).toEqual([expect.objectContaining({ fromPackage: "apps/web", toPackage: "packages/a", via: "workspace-name", viaEntry: true })]);
  });

  it.each([
    ["@acme/a", true],
    ["@acme/a/src/internal/x", false],
    ["@acme/b/sub", true], // a declared export is public
    ["@acme/b/other", false],
    ["@acme/b-extra", true], // not mistaken for @acme/b
  ])("%s -> entry=%s", (spec, viaEntry) => {
    const [i] = classify(src("apps/web/src/main.ts", spec));
    expect(i?.viaEntry).toBe(viaEntry);
    if (spec === "@acme/b-extra") expect(i?.toPackage).toBe("packages/b-extra");
  });

  it("classifies relative cross-package imports as entry or deep, and ignores same-package and out-of-repo ones", () => {
    const r = classify(src("packages/a/src/x.ts", "../../b/src/index", "../../b/src/deep/y", "./z", "../../../../outside"), src("packages/a/src/z.ts", "@acme/a"));
    expect(r.map((i) => [i.specifier, i.viaEntry])).toEqual([
      ["../../b/src/deep/y", false],
      ["../../b/src/index", true],
    ]);
  });

  it("counts re-exports (`export { x } from`, `export * from`, multi-line) the parser's import list omits", () => {
    const barrel: RepoFile = { ...src("apps/web/src/index.ts"), content: 'export { a } from "@acme/a";\nexport type {\n  B,\n} from "@acme/b";\nexport * from "@acme/a/deep";\n// export { c } from "@acme/b-extra";\nconst s = "export { d } from \'@acme/a\'";' };
    expect(classify(barrel).map((i) => [i.specifier, i.viaEntry])).toEqual([["@acme/a", true], ["@acme/a/deep", false], ["@acme/b", true]]);
  });

  it("never counts test files as importers", () => {
    expect(classify(src("apps/web/src/main.test.ts", "@acme/a"))).toEqual([]);
  });

  it("is order-independent", () => {
    const a = src("apps/web/src/a.ts", "@acme/a");
    const b = src("apps/web/src/b.ts", "@acme/b/x");
    expect(classify(a, b)).toEqual(classify(b, a));
  });
});

describe("package graph and boundary discipline", () => {
  it("finds a cycle through workspace-name imports and reports violations through layering", () => {
    const imports = classify(src("packages/a/src/x.ts", "@acme/b"), src("packages/b/src/y.ts", "@acme/b-extra"), src("packages/b-extra/src/z.ts", "@acme/a"));
    const g = computePackageGraph(packageEdgesFrom(imports), 4);
    expect(g).toEqual({ packages: 4, edges: 3, cycles: [["packages/a", "packages/b", "packages/b-extra"]] });
  });

  it("reports an acyclic graph with no cycles", () => {
    const g = computePackageGraph(packageEdgesFrom(classify(src("apps/web/src/m.ts", "@acme/a"))), 4);
    expect(g.cycles).toEqual([]);
    expect(g.edges).toBe(1);
  });

  it("measures barrel-only versus deep imports as N of M", () => {
    const items = measureImportBoundary(classify(src("apps/web/src/a.ts", "@acme/a", "@acme/b", "@acme/b/other", "@acme/a/deep")));
    expect(items.find((i) => i.id === "import-boundary:cross-package-via-entry")).toMatchObject({ numerator: 2, denominator: 4 });
    expect(items.find((i) => i.id === "import-boundary:imported-packages-never-deep-imported")).toMatchObject({ numerator: 0, denominator: 2 });
    expect(measureImportBoundary([])).toEqual([]);
  });
});

describe("tsconfig path aliases are judged by where they point, not assumed deep", () => {
  const tsconfig = (dir: string, paths: Record<string, string[]>, baseUrl?: string): RepoFile => ({
    path: `${dir}/tsconfig.json`,
    language: "json",
    // comments and trailing commas are legal in tsconfig
    content: `{ // c\n "compilerOptions": { ${baseUrl ? `"baseUrl": "${baseUrl}",` : ""} "paths": ${JSON.stringify(paths)}, }, }`,
  });
  const withAliases = (cfg: RepoFile, ...extra: RepoFile[]) => classifyPackageImports([...FILES, cfg, ...extra], ROOTS, workspacePackagesFrom(FILES));

  it.each([
    ["alias to the package entry", { "@a": ["../../packages/a/src/index.ts"] }, "@a", true],
    ["alias to the package directory", { "@a": ["../../packages/a"] }, "@a", true],
    ["wildcard alias to a deep file", { "@a/*": ["../../packages/a/src/*"] }, "@a/internal/x", false],
    ["wildcard alias resolving to the entry file", { "@a/*": ["../../packages/a/src/*"] }, "@a/index", true],
    ["alias into the importer's own package is no edge", { "@self/*": ["./src/*"] }, "@self/x", null],
    ["alias to a directory no unit owns is no edge", { "@stray/*": ["../../reports/*"] }, "@stray/x", null],
    ["unmapped bare specifier is external", { "@a": ["../../packages/a"] }, "lodash", null],
  ])("%s", (_n, paths, spec, entry) => {
    const r = withAliases(tsconfig("apps/web", paths as Record<string, string[]>), src("apps/web/src/m.ts", spec as string));
    if (entry === null) expect(r).toEqual([]);
    else expect(r).toEqual([expect.objectContaining({ toPackage: "packages/a", via: "alias", viaEntry: entry })]);
  });
});
