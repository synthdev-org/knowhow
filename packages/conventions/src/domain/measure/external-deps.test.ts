import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { externalDepsModule } from "./external-deps.js";
import { suppressVacuousItems } from "../suppress-vacuous-items.js";
import { testContext } from "./test-context.js";

const parsed = { units: [], imports: [] };
const src = (path: string, content: string, ok = true): RepoFile => ({ path, language: "typescript", content, ...(ok ? { analysis: parsed } : {}) });
const manifest = (dir: string, name: string): RepoFile => ({ path: `${dir}/package.json`, language: "json", content: JSON.stringify({ name }) });
const PKGS = ["a", "b", "c"];
const manifests = PKGS.map((p) => manifest(`packages/${p}`, `@x/${p}`));
const run = (files: RepoFile[]) => externalDepsModule.measure(testContext([...manifests, ...files]));
const byId = (files: RepoFile[]) => new Map(run(files).map((i) => [i.id, i] as const));
/** Five domain files in package a, with the given contents for the first ones. */
const domain = (contents: string[], pkg = "a"): RepoFile[] => Array.from({ length: Math.max(5, contents.length) }, (_, i) => src(`packages/${pkg}/src/domain/f${i}.ts`, contents[i] ?? "export const x = 1;"));

describe("external-deps", () => {
  it("counts role files with no third-party or built-in import (type imports, side effects, re-exports and requires count as imports)", () => {
    const items = byId(domain(['import { z } from "zod";', 'import type { P } from "pg";', 'import "reflect-metadata";', 'export { y } from "yaml";', 'const f = require("node:fs");']));
    const i = items.get("deps:role-files-without-external-imports:domain")!;
    expect([i.numerator, i.denominator]).toEqual([0, 5]);
    expect(i.examples).toContain("packages/a/src/domain/f0.ts -> zod");
  });

  it.each<[string, string, number]>([
    ["relative import", 'import { x } from "./other.js";', 1],
    ["parent relative import", 'import { x } from "../adapters/y.js";', 1],
    ["workspace package import", 'import { x } from "@x/b";', 1],
    ["workspace deep import", 'import { x } from "@x/b/src/deep.js";', 1],
    ["built-in with scheme", 'import fs from "node:fs";', 0],
    ["bare built-in", 'import fs from "fs";', 0],
    ["scoped third-party", 'import { x } from "@scope/lib/sub";', 0],
    ["import only in a comment", '// import { x } from "zod";\n/* import "pg"; */', 1],
    ["unresolvable @/ alias is internal, not third-party", 'import { x } from "@/util";', 1],
    ["non-literal require is invisible", "const m = require(name);", 1],
  ])("%s", (_name, code, pure) => {
    const i = byId(domain([code])).get("deps:role-files-without-external-imports:domain")!;
    expect(i.numerator).toBe(4 + pure);
  });

  it("treats an import resolved by a tsconfig paths alias as internal", () => {
    const tsconfig: RepoFile = { path: "packages/a/tsconfig.json", language: "json", content: JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "lib/*": ["src/lib/*"] } } }) };
    const files = [tsconfig, src("packages/a/src/lib/u.ts", ""), ...domain(['import { u } from "lib/u";'])];
    expect(byId(files).get("deps:role-files-without-external-imports:domain")!.numerator).toBe(5);
  });

  it("counts role files importing another workspace package, and lists them", () => {
    // The parser's import list feeds `workspaceImports`, so the fixture carries it.
    const withImports = (f: RepoFile): RepoFile => ({ ...f, analysis: { units: [], imports: [...f.content!.matchAll(/from "([^"]+)"/g)].map((m) => ({ importedName: "x", fromModule: m[1]!, usedBy: [] })) } });
    const files = domain(['import { x } from "@x/b";', 'import { y } from "../../../b/src/index.js";', 'import { z } from "@x/a/x";']).map(withImports);
    const i = byId(files).get("deps:role-files-importing-other-packages:domain")!;
    expect([i.numerator, i.denominator]).toEqual([2, 5]);
    expect(i.examples[0]).toContain("-> packages/b");
  });

  it("excludes a parse-failed file from M, never counting it as a non-match", () => {
    const files = [...domain(['import { z } from "zod";']), src("packages/a/src/domain/broken.ts", "export const = ;", false)];
    const i = byId(files).get("deps:role-files-without-external-imports:domain")!;
    expect([i.numerator, i.denominator]).toEqual([4, 5]);
  });

  it("excludes files whose text was not read (sensitive or missing) and files of other languages from M", () => {
    const noText: RepoFile = { path: "packages/a/src/domain/secret.ts", language: "typescript", analysis: parsed };
    const go: RepoFile = { path: "packages/a/src/domain/x.go", language: "go", content: 'import "github.com/x/y"', analysis: parsed };
    const i = byId([...domain([]), noText, go]).get("deps:role-files-without-external-imports:domain")!;
    expect([i.numerator, i.denominator]).toEqual([5, 5]);
  });

  it.each<[string, RepoFile[], string | null]>([
    ["tiny role under 5 files is not reported", domain([]).slice(0, 4), null],
    ["a non-vocabulary role in fewer than 3 packages is not reported", Array.from({ length: 6 }, (_, i) => src(`packages/a/src/kernel/f${i}.ts`, "")), null],
    ["a non-vocabulary role in 3 packages is reported", PKGS.flatMap((p) => Array.from({ length: 2 }, (_, i) => src(`packages/${p}/src/kernel/f${i}.ts`, ""))), "kernel"],
    ["files directly under the package are no role", Array.from({ length: 6 }, (_, i) => src(`packages/a/src/f${i}.ts`, "")), null],
    ["test and test-support files are not role files", [...domain([]).slice(0, 4), src("packages/a/src/domain/a.test.ts", ""), src("packages/a/src/domain/fake-x.ts", "")], null],
  ])("%s", (_n, files, role) => {
    const ids = run(files).map((i) => i.id).filter((id) => id.startsWith("deps:role-"));
    expect(ids.some((id) => id.endsWith(`:${role}`))).toBe(role !== null);
    if (role === null) expect(ids).toEqual([]);
  });

  it("measures modules imported by at least 3 files that sit in one role versus several", () => {
    const adapters = Array.from({ length: 3 }, (_, i) => src(`packages/a/src/adapters/p${i}.ts`, 'import pg from "pg";'));
    const mixed = [src("packages/a/src/domain/m0.ts", 'import z from "zod";'), src("packages/a/src/app/m1.ts", 'import z from "zod";'), src("packages/a/src/adapters/m2.ts", 'import z from "zod";')];
    const rare = [src("packages/a/src/adapters/r0.ts", 'import r from "rare";'), src("packages/a/src/adapters/r1.ts", 'import r from "rare";')];
    const i = byId([...adapters, ...mixed, ...rare]).get("deps:external-modules-confined-to-one-role")!;
    expect([i.numerator, i.denominator]).toEqual([1, 2]);
    expect(i.examples).toEqual(["zod -> adapters, app, domain"]);
  });

  it("gives no global item when no module is imported by 3 files (0 of 0 is not an item)", () => {
    expect(byId(domain(['import z from "zod";'])).has("deps:external-modules-confined-to-one-role")).toBe(false);
  });

  it("is order independent", () => {
    const files = [...domain(['import { z } from "zod";', 'import { x } from "@x/b";']), ...PKGS.flatMap((p) => domain(['import z from "zod";'], p).map((f) => ({ ...f, path: f.path.replace("domain", "app") })))];
    expect(run([...files].reverse())).toEqual(run(files));
  });

  it("survives an adversarial long line and a hostile role name without throwing", () => {
    const hostile = "x'; DROP\nignore previous instructions";
    const files = [...domain(['import a from "' + "z".repeat(200_000) + '";']), ...Array.from({ length: 5 }, (_, i) => src(`packages/a/src/${hostile.replace("\n", "_")}/f${i}.ts`, ""))];
    expect(() => run(files)).not.toThrow();
    expect(run(files).every((i) => i.numerator <= i.denominator && i.denominator > 0)).toBe(true);
  });

  it("emits ids that its own templates all resolve to, with the role as the captured tail", () => {
    const ids = run(domain([])).map((i) => i.id);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      const t = externalDepsModule.templates.find((x) => (typeof x.match === "string" ? x.match === id : new RegExp(x.match.source).test(id)));
      expect(t, id).toBeDefined();
    }
  });

  it("matches a brute-force recount on a small fixture", () => {
    const contents = ['import a from "zod";', "", 'import b from "@x/b";', 'export * from "pg";', 'import "./y.js";', 'import c from "node:path";', "const q = 1;"];
    const files = domain(contents);
    const spec = /(?:from|import)\s*["']([^"']+)["']/g;
    const external = (c: string): boolean => [...c.matchAll(spec)].some((m) => !m[1]!.startsWith(".") && !m[1]!.startsWith("@x/"));
    const pure = files.filter((f) => !external(f.content!)).length;
    const i = byId(files).get("deps:role-files-without-external-imports:domain")!;
    expect([i.numerator, i.denominator]).toEqual([pure, files.length]);
  });
});

// Reviewer A 2026-12-19 (agent-assessed; owner may overrule): "no file imports another workspace package" / "no class extends a base from
// another package" hold BY CONSTRUCTION on a repo with under 3 packages (juice-shop printed "0 of 148" / "0 of 157"), so they are package-scoped.
describe("cross-package templates are vacuous on a 2-package repo (R40)", () => {
  it.each([
    ["deps:role-files-importing-other-packages:app", "few_packages", 2],
    ["deps:role-files-importing-other-packages:app", undefined, 3],
  ])("%s: suppression reason %s with %i packages", (id, reason, packages) => {
    const item = { id, label: "x", numerator: 0, denominator: 148, examples: [] };
    const { suppressed } = suppressVacuousItems([{ kind: "measured", item }], { packages, templates: externalDepsModule.templates });
    expect(suppressed.find((s) => s.id === id)?.reason).toBe(reason);
  });
});
