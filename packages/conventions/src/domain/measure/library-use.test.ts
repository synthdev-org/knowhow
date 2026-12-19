import { describe, expect, it } from "vitest";

import { MAX_STRING_CHARS } from "../caps.js";
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { renderClaim } from "../render-claim.js";
import { suppressVacuousItems } from "../suppress-vacuous-items.js";
import { libraryUseModule as mod, manifestDeclares, probeOfEntry } from "./library-use.js";
import { API_STYLE_LIBRARIES } from "./catalogues/api-style.js";
import { testContext } from "./test-context.js";

const parsed = (imports: string[] = []) => ({ units: [], imports: imports.map((s) => ({ importedName: "x", fromModule: s, usedBy: [] })) });
const src = (path: string, content: string, ok = true, imports: string[] = []): RepoFile => ({ path, language: path.endsWith(".go") ? "go" : path.endsWith(".py") ? "python" : "typescript", content, ...(ok ? { analysis: parsed(imports) } : {}) });
const manifest = (dir: string): RepoFile => ({ path: `${dir}/package.json`, language: "json", content: JSON.stringify({ name: dir }) });
const PKGS = ["a", "b", "c", "d"];
const manifests = PKGS.map((p) => manifest(`packages/${p}`));
const run = (files: RepoFile[]): MeasuredItem[] => mod.measure(testContext([...manifests, ...files]));
const get = (files: RepoFile[], id: string): MeasuredItem | undefined => run(files).find((i) => i.id === id);
const nm = (i: MeasuredItem | undefined): [number, number] | undefined => (i ? [i.numerator, i.denominator] : undefined);
/** One plain file per package so M = 4 packages. */
const plain = PKGS.map((p) => src(`packages/${p}/src/plain.ts`, "export const x = 1;"));
const imp = (pkg: string, code: string, name = "f.ts"): RepoFile => src(`packages/${pkg}/src/${name}`, code);

describe("lib:<category>:<name> (packages importing a catalogued library)", () => {
  it.each<[string, string, string, [number, number] | undefined]>([
    ["a plain import", `import { z } from "zod";`, "lib:schema-validation:zod", [1, 4]],
    ["a subpath import", `import x from "zod/v4";`, "lib:schema-validation:zod", [1, 4]],
    ["a side-effect import", `import "pino";`, "lib:logging:pino", [1, 4]],
    ["a require call", `const l = require("winston");`, "lib:logging:winston", [1, 4]],
    ["a re-export", `export * from "prom-client";`, "lib:metrics:prom-client", [1, 4]],
    ["a type-only import", `import type { Ability } from "@casl/ability";`, "lib:authn-authz:@casl/ability", [1, 4]],
    ["a lookalike package is not the library", `import x from "zod-fake";`, "lib:schema-validation:zod", undefined],
    ["a name only in a comment", `// import z from "zod";`, "lib:schema-validation:zod", undefined],
    ["an uncatalogued library is no item", `import x from "superstruct";`, "lib:schema-validation:superstruct", undefined],
    ["NestJS Injectable marks a DI container", `import { Injectable } from "@nestjs/common";\n@Injectable()\nexport class S {}`, "lib:di-container:@nestjs/common", [1, 4]],
    ["NestJS without Injectable is no DI container", `import { Controller } from "@nestjs/common";`, "lib:di-container:@nestjs/common", undefined],
  ])("%s", (_n, code, id, expected) => {
    expect(nm(get([...plain, imp("a", code)], id))).toEqual(expected);
  });

  it("counts a package once however many files import the library, and lists the packages", () => {
    const i = get([...plain, imp("a", `import "zod";`, "1.ts"), imp("a", `import "zod";`, "2.ts"), imp("b", `import "zod";`)], "lib:schema-validation:zod")!;
    expect([i.numerator, i.denominator, i.examples]).toEqual([2, 4, ["packages/a", "packages/b"]]);
  });

  it("reads Go and Python imports from the parser's list, each only for its own language", () => {
    const files = [
      src("packages/a/main.go", "package a", true, ["go.uber.org/zap", "pydantic"]),
      src("packages/b/m.py", "import pydantic", true, ["pydantic.v1", "go.uber.org/zap"]),
      src("packages/c/main.go", "package c", true, ["github.com/google/wire"]),
    ];
    const ids = Object.fromEntries(run(files).map((i) => [i.id, i.numerator]));
    expect(ids).toMatchObject({ "lib:logging:go.uber.org/zap": 1, "lib:schema-validation:pydantic": 1, "lib:di-container:github.com/google/wire": 1 });
  });

  it("keeps at most 8 libraries per category, the most used first, ties by name", () => {
    const names = ["zod", "joi", "yup", "ajv", "valibot", "io-ts", "@sinclair/typebox", "class-validator"];
    const files = [...plain, ...names.map((n, i) => imp(PKGS[i % 4]!, `import "${n}";`, `${i}.ts`)), imp("b", `import "zod";`, "z2.ts")];
    const ids = run(files).filter((i) => i.id.startsWith("lib:schema-validation:"));
    expect(ids.length).toBe(8);
    expect(ids.map((i) => i.id)[0]).toBe("lib:schema-validation:zod");
  });

  it("excludes a parse-failed file from M and ignores test files", () => {
    const files = [...plain, imp("a", `import "zod";`), src("packages/b/src/broken.ts", "import 'zod'; const =", false), src("packages/c/src/x.test.ts", `import "zod";`)];
    expect(nm(get(files, "lib:schema-validation:zod"))).toEqual([1, 4]);
    const onlyBroken = [...manifests, src("packages/a/src/broken.ts", "import 'zod';", false), ...plain.slice(1)];
    expect(nm(mod.measure(testContext(onlyBroken)).find((i) => i.id === "lib:schema-validation:zod"))).toBeUndefined();
  });

  it("skips an oversized file instead of counting a non-match", () => {
    const big = imp("a", `import "zod";${" ".repeat(MAX_STRING_CHARS)}`);
    expect(get([...plain.slice(1), big], "lib:schema-validation:zod")).toBeUndefined();
  });

  it("is not fooled by an adversarial long line", () => {
    const line = `const s = "${"x".repeat(5_000)}"; import "zod";`;
    expect(get([...plain, imp("a", `import z from "zod";\n${line}`)], "lib:schema-validation:zod")?.numerator).toBe(1);
  });
});

describe("validation:schema-import-files-in-role", () => {
  const role = (r: string, n: number, withZod: number): RepoFile[] => Array.from({ length: n }, (_, i) => imp("a", i < withZod ? `import "zod";` : "export {}", `${r}/f${i}.ts`));
  it("counts files per role with at least 5 files", () => {
    const i = get([...role("http", 5, 4), ...role("domain", 6, 0), ...role("small", 4, 4)], "validation:schema-import-files-in-role:http")!;
    expect(nm(i)).toEqual([4, 5]);
    expect(i.examples.length).toBe(4);
    expect(nm(get([...role("http", 5, 4), ...role("domain", 6, 0)], "validation:schema-import-files-in-role:domain"))).toEqual([0, 6]);
    expect(get([...role("http", 5, 4), ...role("small", 4, 4)], "validation:schema-import-files-in-role:small")).toBeUndefined();
  });
  it("gives no item when the repository never imports a validation library", () => {
    expect(run(role("http", 6, 0)).filter((i) => i.id.startsWith("validation:"))).toEqual([]);
  });
  it("excludes parse-failed files from M", () => {
    const files = [...role("http", 5, 3), src("packages/a/src/http/bad.ts", `import "zod"; =`, false)];
    expect(nm(get(files, "validation:schema-import-files-in-role:http"))).toEqual([3, 5]);
  });
});

describe("obs:console-calls-in-source-files", () => {
  it.each([
    ["console.log", "console.log('x')", true],
    ["console.error with spaces", "console.error  ('x')", true],
    ["console.debug", "console.debug(1)", true],
    ["console.table is not catalogued", "console.table(x)", false],
    ["a name like myconsole.log", "myconsole.log(1)", false],
    ["a comment line", "// console.log('x')", false],
  ])("%s", (_n, code, hit) => {
    const files = [imp("a", code, "c.ts"), imp("a", "export {}", "d.ts"), imp("b", "export {}", "e.ts")];
    expect(nm(get(files, "obs:console-calls-in-source-files"))).toEqual([hit ? 1 : 0, 3]);
  });
  it("excludes parse-failed files and test files from M", () => {
    const files = [imp("a", "console.log(1)"), imp("b", "export {}"), src("packages/c/src/x.test.ts", "console.log(1)"), src("packages/c/src/bad.ts", "console.log(1) =", false)];
    expect(nm(get(files, "obs:console-calls-in-source-files"))).toEqual([1, 2]);
  });
});

describe("obs:metric-names", () => {
  const metrics = (pkg: string, names: string[], file = "m.ts"): RepoFile =>
    imp(pkg, `import { Counter } from "prom-client";\n${names.map((n) => `new Counter({\n  name: '${n}',\n  help: 'h' });`).join("\n")}`, file);
  const names = ["http_requests_total", "http_latency_seconds", "db_rows", "queue_depth_count", "http_errors"];

  it("counts unit suffixes and package-unique prefixes over distinct literal names", () => {
    const files = [...plain, metrics("a", names.slice(0, 2)), metrics("b", names.slice(2, 4)), metrics("c", names.slice(4))];
    expect(nm(get(files, "obs:metric-names-with-unit-suffix"))).toEqual([3, 5]);
    // http_ is used by packages a and c, so those 3 names share it; db_ and queue_ belong to one package each.
    const p = get(files, "obs:metric-names-with-package-prefix")!;
    expect([p.numerator, p.denominator]).toEqual([2, 5]);
    expect(p.examples).toEqual(["http_errors", "http_latency_seconds", "http_requests_total"]);
  });
  it("reads .observe/.inc/.count calls with a literal first argument, only in files that import a metrics library", () => {
    const calls = imp("a", `import client from "prom-client";\nh.observe('a_one_seconds', 1); c.inc('a_two_total'); m.count('a_three_count'); m.gauge('a_four_bytes'); m.inc('a_five_info');`);
    const noLib = imp("b", `db.count('rows_total'); c.inc('b_total');`);
    expect(nm(get([...plain, calls, noLib], "obs:metric-names-with-unit-suffix"))).toEqual([5, 5]);
  });
  it("is suppressed below 5 names, ignores dynamic names, comments and non-name literals", () => {
    const few = metrics("a", names.slice(0, 4));
    expect(get([...plain, few], "obs:metric-names-with-unit-suffix")).toBeUndefined();
    const noise = imp("b", `import c from "prom-client";\nc.inc(name); c.inc(\`x_\${y}\`);\n// c.inc('commented_total')\nc.inc('has space');`);
    expect(get([...plain, few, noise], "obs:metric-names-with-unit-suffix")).toBeUndefined();
  });
  it("rejects a hostile name with markup or quotes", () => {
    const hostile = imp("a", `import c from "prom-client";\nc.inc('x"; DROP <b>'); ${names.map((n) => `c.inc('${n}');`).join(" ")}`);
    const i = get([...plain, hostile], "obs:metric-names-with-unit-suffix")!;
    expect(i.denominator).toBe(5);
    expect(i.examples.join()).not.toContain("<");
  });
});

describe("api:style:<style>", () => {
  it.each<[string, RepoFile[], string, [number, number] | undefined]>([
    ["express is rest", [imp("a", `import express from "express";`)], "api:style:rest", [1, 4]],
    ["nest is rest", [imp("a", `import { Module } from "@nestjs/common";`)], "api:style:rest", [1, 4]],
    ["apollo is graphql", [imp("a", `import { ApolloServer } from "@apollo/server";`)], "api:style:graphql", [1, 4]],
    ["a .graphql file is graphql", [src("packages/b/schema.graphql", "type Q { a: Int }", false)], "api:style:graphql", [1, 4]],
    ["a .proto file is grpc", [src("packages/b/api/x.proto", "syntax = 'proto3';", false)], "api:style:grpc", [1, 4]],
    ["grpc-js is grpc", [imp("c", `import * as g from "@grpc/grpc-js";`)], "api:style:grpc", [1, 4]],
    ["the mcp sdk client is not an mcp API", [imp("a", `import { Client } from "@modelcontextprotocol/sdk/client/index.js";`)], "api:style:mcp", undefined],
    ["the mcp sdk server is mcp", [imp("a", `import { Server } from "@modelcontextprotocol/sdk/server/index.js";`)], "api:style:mcp", [1, 4]],
    ["a trpc scope is trpc", [imp("a", `import { initTRPC } from "@trpc/server";`)], "api:style:trpc", [1, 4]],
    ["openapi.yaml is openapi", [src("packages/d/openapi.yaml", "openapi: 3", false)], "api:style:openapi", [1, 4]],
    ["swagger.json is openapi", [src("packages/d/docs/swagger.json", "{}", false)], "api:style:openapi", [1, 4]],
    ["a definition file under a test or fixtures path does not count", [src("packages/d/fixtures/x.proto", "x", false)], "api:style:grpc", undefined],
    ["a definition file outside any package does not count", [src("proto/x.proto", "x", false)], "api:style:grpc", undefined],
    ["a library nobody imports is no item", [imp("a", "export {}")], "api:style:trpc", undefined],
  ])("%s", (_n, files, id, expected) => {
    expect(nm(get([...plain, ...files], id))).toEqual(expected);
  });
  it("counts a package once when it both imports a library and holds a definition file", () => {
    const files = [...plain, imp("a", `import "express";`), imp("b", `import "@grpc/grpc-js";`), src("packages/b/y.proto", "y", false), src("packages/b/z.proto", "z", false)];
    expect(nm(get(files, "api:style:grpc"))).toEqual([1, 4]);
  });
  it("emits no per-library item for the api-style category", () => {
    expect(run([...plain, imp("a", `import "express";`)]).filter((i) => i.id.startsWith("lib:api"))).toEqual([]);
  });
});

describe("auth:permission-check-files-in-role", () => {
  const f = (role: string, i: number, code: string): RepoFile => imp("a", code, `${role}/f${i}.ts`);
  const guarded = `import { Ability } from "@casl/ability";\nif (ability.can("read", x)) {}`;
  it.each<[string, string, boolean]>([
    ["can", `if (a.can("x")) {}`, true],
    ["cannot", `if (a.cannot("x")) {}`, true],
    ["hasPermission", `hasPermission(u, "x")`, true],
    ["requireRole", `requireRole("admin")`, true],
    ["scan( is not can(", `scan(x)`, false],
    ["a comment line", `// a.can("x")`, false],
  ])("a file importing casl and calling %s", (_n, call, hit) => {
    const files = [f("http", 0, `import { Ability } from "@casl/ability";\n${call}`), f("http", 1, guarded), f("domain", 2, guarded)];
    expect(nm(get(files, "auth:permission-check-files-in-role:http"))).toEqual([hit ? 2 : 1, hit ? 3 : 2]);
  });
  it("needs an authorization library: passport or bcrypt plus a can( call is not enough, a can( call alone neither", () => {
    const files = [f("http", 0, `import p from "passport";\na.can("x")`), f("http", 1, `import b from "bcrypt";\na.can("x")`), f("http", 2, `a.can("x")`), f("domain", 3, guarded)];
    expect(nm(get(files, "auth:permission-check-files-in-role:domain"))).toEqual([1, 1]);
    expect(get(files, "auth:permission-check-files-in-role:http")).toBeUndefined();
  });
  it("excludes a parse-failed file", () => {
    const bad = src("packages/a/src/http/bad.ts", guarded + " =", false);
    expect(nm(get([f("http", 0, guarded), bad], "auth:permission-check-files-in-role:http"))).toEqual([1, 1]);
  });
});

describe("module contract", () => {
  const shuffle = <T,>(xs: T[]): T[] => [...xs].sort((a, b) => ((a as RepoFile).path < (b as RepoFile).path ? 1 : -1));
  const repo = [
    ...plain,
    imp("a", `import "zod";\nimport "pino";\nconsole.log(1);\nimport e from "express";`),
    imp("b", `import "zod";`, "x.ts"),
    src("packages/c/api.proto", "x", false),
    ...Array.from({ length: 5 }, (_, i) => imp("d", i < 4 ? `import "zod";` : "export {}", `http/h${i}.ts`)),
  ];

  it("gives the same items whatever the file order", () => {
    expect(run(shuffle(repo))).toEqual(run(repo));
  });

  it("has a template for every emitted item and stays within maxItems", () => {
    const items = run(repo);
    expect(items.length).toBeGreaterThan(5);
    expect(items.length).toBeLessThanOrEqual(mod.maxItems);
    for (const i of items) expect(renderClaim({ kind: "measured", item: i }, mod.templates), i.id).toBeDefined();
  });

  it("renders fixed sentences with quantifiers computed from N of M", () => {
    const zod = run(repo).find((i) => i.id === "lib:schema-validation:zod")!;
    const text = renderClaim({ kind: "measured", item: zod }, mod.templates)!.text;
    expect(text).toBe("Most packages with non-test source files import 'zod' (a schema-validation library) (3 of 4).");
  });

  it("suppresses a tiny-sample item through vacuity (fewer than 3 packages)", () => {
    const items = mod.measure(testContext([manifest("p/a"), manifest("p/b"), src("p/a/src/f.ts", `import "zod";`), src("p/b/src/g.ts", "export {}")]));
    const item = items.find((i) => i.id === "lib:schema-validation:zod")!;
    const { suppressed } = suppressVacuousItems([{ kind: "measured", item }], { packages: 2, templates: mod.templates });
    expect(suppressed.map((s) => s.reason)).toEqual(["few_packages"]);
  });

  it("renders a hostile role name inertly, quoted and length-capped", () => {
    const evil = `x'; </b> ${"y".repeat(100)}`;
    const item = { id: `validation:schema-import-files-in-role:${evil}`, label: "l", numerator: 3, denominator: 5, examples: [] };
    const text = renderClaim({ kind: "measured", item }, mod.templates)!.text;
    expect(text.length).toBeLessThan(260);
    expect(text).toMatch(/^Some source files in '/);
  });

  it("matches a brute-force recount on a small fixture", () => {
    const files = [...plain, imp("a", `import "zod";`), imp("b", `import "zod";`), imp("b", `import "pino";`, "g.ts")];
    const brute = (lib: string): number => PKGS.filter((p) => files.some((f) => f.path.startsWith(`packages/${p}/`) && new RegExp(`from "${lib}"|import "${lib}"`).test(f.content ?? ""))).length;
    expect(get(files, "lib:schema-validation:zod")!.numerator).toBe(brute("zod"));
    expect(get(files, "lib:logging:pino")!.numerator).toBe(brute("pino"));
  });
});

describe("discoverable: manifests alone predict which packages use a library (FLAG-2)", () => {
  const withDeps = (dir: string, deps: string[]): RepoFile => ({ path: `${dir}/package.json`, language: "json", content: JSON.stringify({ name: dir, devDependencies: Object.fromEntries(deps.map((d) => [d, "1"])) }) });
  const m = (declared: Record<string, string[]>): RepoFile[] => PKGS.map((p) => withDeps(`packages/${p}`, declared[p] ?? []));
  const flagged = (files: RepoFile[], id: string): boolean | undefined => mod.measure(testContext(files)).find((i) => i.id === id)?.discoverable;
  const zod = (pkg: string): RepoFile => imp(pkg, `import { z } from "zod";`);

  it.each<[string, Record<string, string[]>, RepoFile[], string, boolean | undefined]>([
    ["every importer declares it", { a: ["zod"] }, [zod("a")], "lib:schema-validation:zod", true],
    ["an import its package does not declare stays non-discoverable", {}, [zod("a")], "lib:schema-validation:zod", undefined],
    ["a package declaring it without importing it does not break it (importers are a subset of declarers)", { a: ["zod"], b: ["zod"] }, [zod("a")], "lib:schema-validation:zod", true],
    ["one importer that does not declare it breaks it, whoever else does", { a: ["zod"], b: [] }, [zod("a"), zod("b")], "lib:schema-validation:zod", undefined],
    ["a subpath-only entry is matched through its package name (mcp sdk)", { a: ["@modelcontextprotocol/sdk"] }, [imp("a", `import { S } from "@modelcontextprotocol/sdk/server/index.js";`)], "api:style:mcp", true],
    ["a package under a definition-file style is not predicted by a manifest", { a: ["@grpc/grpc-js"] }, [imp("a", `import "@grpc/grpc-js";`), src("packages/b/x.proto", "x", false)], "api:style:grpc", undefined],
    ["a library family with no probes (openapi) is never discoverable", {}, [src("packages/d/openapi.yaml", "openapi: 3", false)], "api:style:openapi", undefined],
  ])("%s", (_n, declared, files, id, want) => {
    expect(flagged([...m(declared), ...plain, ...files], id)).toBe(want);
  });

  it("reads a Python package's pyproject.toml and a Go package's go.mod, and leaves the flag when no manifest of the language is readable", () => {
    const py = (pkg: string, toml: string): RepoFile[] => [{ path: `packages/${pkg}/pyproject.toml`, language: "toml", content: toml }, src(`packages/${pkg}/m.py`, "import pydantic", true, ["pydantic"])];
    const go = (pkg: string, mod2: string): RepoFile[] => [{ path: `packages/${pkg}/go.mod`, language: "go", content: mod2 }, src(`packages/${pkg}/main.go`, "package x", true, ["go.uber.org/zap"])];
    expect(flagged([...py("a", 'dependencies = ["pydantic>=2"]'), ...py("b", "dependencies = []")], "lib:schema-validation:pydantic")).toBeUndefined();
    expect(flagged(py("a", 'dependencies = ["pydantic>=2"]'), "lib:schema-validation:pydantic")).toBe(true);
    expect(flagged(py("a", 'dependencies = ["pydantic-settings"]'), "lib:schema-validation:pydantic")).toBeUndefined();
    expect(flagged(go("a", "require go.uber.org/zap v1.27"), "lib:logging:go.uber.org/zap")).toBe(true);
    expect(flagged(go("a", "module x"), "lib:logging:go.uber.org/zap")).toBeUndefined();
    expect(flagged([src("packages/a/main.go", "package x", true, ["go.uber.org/zap"]), manifest("packages/a")], "lib:logging:go.uber.org/zap")).toBeUndefined();
  });

  it("manifestDeclares is null when no manifest of the family exists and never reads a Go standard-library path from go.mod", () => {
    const ctx = testContext([manifest("packages/a"), src("packages/a/main.go", "package x", true, [])]);
    const goLib = { name: "testing", family: "go", specs: ["testing"] } as const;
    expect(manifestDeclares(ctx, "packages/a", probeOfEntry(goLib))).toBeNull();
    expect(manifestDeclares(ctx, "packages/a", probeOfEntry(API_STYLE_LIBRARIES.rest[0]!))).toBe(false);
  });
});

// FLAG-2 / FLAG-3 (agent-assessed 2026-12-19; owner may overrule): a library-presence item is discoverable when the importing packages' own manifests
// declare the library (the manifest alone predicts it); an undeclared import, a mixed repo or an unreadable manifest stays non-discoverable.
describe("manifest-predicted items are discoverable", () => {
  const pk = (p: string, deps: string[] = []): RepoFile => ({ path: `packages/${p}/package.json`, language: "json", content: JSON.stringify({ name: p, dependencies: Object.fromEntries(deps.map((d) => [d, "1"])) }) });
  const text = (path: string, content: string): RepoFile => ({ path, language: "text", content });
  const find = (files: RepoFile[], id: string): MeasuredItem | undefined => mod.measure(testContext(files)).find((i) => i.id === id);
  const disc = (files: RepoFile[], id: string): boolean | undefined => { const i = find(files, id); return i ? i.discoverable === true : undefined; };
  const none = (...except: string[]) => PKGS.filter((p) => !except.includes(p)).map((p) => pk(p));

  it.each<[string, RepoFile[], string, boolean | undefined]>([
    ["importer declares the library", [pk("a", ["zod"]), ...none("a"), imp("a", `import "zod";`)], "lib:schema-validation:zod", true],
    ["importer declares only a subpath-bearing library name", [pk("a", ["@casl/ability"]), ...none("a"), imp("a", `import { Ability } from "@casl/ability";`)], "lib:authn-authz:@casl/ability", true],
    ["importer does not declare the library", [...none(), imp("a", `import "zod";`)], "lib:schema-validation:zod", false],
    ["one of two importers does not declare it", [pk("a", ["pino"]), ...none("a"), imp("a", `import "pino";`), imp("b", `import "pino";`)], "lib:logging:pino", false],
    ["both importers declare it", [pk("a", ["pino"]), pk("b", ["pino"]), ...none("a", "b"), imp("a", `import "pino";`), imp("b", `import "pino";`)], "lib:logging:pino", true],
    ["a package that declares it without importing does not break the prediction", [pk("a", ["pino"]), pk("b", ["pino"]), ...none("a", "b"), imp("a", `import "pino";`)], "lib:logging:pino", true],
    ["a lookalike dependency is not the library", [pk("a", ["pino-pretty"]), ...none("a"), imp("a", `import "pino";`)], "lib:logging:pino", false],
    ["a python importer whose requirements.txt names the library", [...none(), text("packages/a/requirements.txt", "Pydantic>=2\nrequests\n"), src("packages/a/m.py", "import pydantic", true, ["pydantic"])], "lib:schema-validation:pydantic", true],
    ["a python importer that does not declare it", [...none(), text("packages/a/requirements.txt", "requests\n"), src("packages/a/m.py", "import pydantic", true, ["pydantic"])], "lib:schema-validation:pydantic", false],
    ["a python importer with no readable manifest is never guessed discoverable", [...none(), src("packages/a/m.py", "import pydantic", true, ["pydantic"])], "lib:schema-validation:pydantic", false],
    ["a go importer whose go.mod names the module", [...none(), text("packages/a/go.mod", "module x\n\nrequire go.uber.org/zap v1.27.0\n"), src("packages/a/main.go", "package a", true, ["go.uber.org/zap"])], "lib:logging:go.uber.org/zap", true],
    ["a go importer with no go.mod", [...none(), src("packages/a/main.go", "package a", true, ["go.uber.org/zap"])], "lib:logging:go.uber.org/zap", false],
    ["the mcp server import with a declared sdk", [pk("a", ["@modelcontextprotocol/sdk"]), ...none("a"), imp("a", `import { Server } from "@modelcontextprotocol/sdk/server/index.js";`)], "api:style:mcp", true],
    ["the mcp server import without a declaration", [...none(), imp("a", `import { Server } from "@modelcontextprotocol/sdk/server/index.js";`)], "api:style:mcp", false],
  ])("%s", (_n, files, id, expected) => expect(disc(files, id)).toBe(expected));
});

describe("validation by role: scope and discoverability (FLAG-3)", () => {
  const pk = (p: string, deps: string[] = []): RepoFile => ({ path: `packages/${p}/package.json`, language: "json", content: JSON.stringify({ name: p, dependencies: Object.fromEntries(deps.map((d) => [d, "1"])) }) });
  const bucket = (pkg: string, role: string, n: number, withZod: number): RepoFile[] => Array.from({ length: n }, (_, i) => imp(pkg, i < withZod ? `import "zod";` : "export {}", `${role}/f${i}.ts`));
  const val = (files: RepoFile[], role: string): MeasuredItem | undefined => mod.measure(testContext(files)).find((i) => i.id === `validation:schema-import-files-in-role:${role}`);

  it.each<[string, RepoFile[], boolean]>([
    ["a package declaring zod whose bucket imports it", [pk("a", ["zod"]), ...bucket("a", "http", 5, 3)], true],
    ["a package declaring no library and a bucket importing none", [pk("a"), ...bucket("a", "http", 5, 0), ...bucket("a", "x", 5, 5).slice(0, 0), imp("b", `import "zod";`)], true],
    ["a package declaring zod whose bucket imports none of it (the mixed case)", [pk("a", ["zod"]), ...bucket("a", "http", 5, 0), imp("b", `import "zod";`)], false],
    ["a bucket importing zod with no declaration", [pk("a"), ...bucket("a", "http", 5, 3)], false],
    ["two owners, one declares and imports, one neither", [pk("a", ["zod"]), pk("b"), ...bucket("a", "http", 3, 3), ...bucket("b", "http", 3, 0)], true],
    ["two owners, one declares without importing", [pk("a", ["zod"]), pk("b", ["zod"]), ...bucket("a", "http", 3, 3), ...bucket("b", "http", 3, 0)], false],
  ])("%s", (_n, files, expected) => expect(val(files, "http")?.discoverable === true).toBe(expected));

  it("leaves Go and Python files out of M: the catalogue has no Go entry, so Go files could never match", () => {
    const go = Array.from({ length: 6 }, (_, i) => src(`packages/a/cmd/g${i}.go`, "package a", true, []));
    const i = val([pk("a", ["zod"]), ...bucket("a", "cmd", 5, 2), ...go], "cmd")!;
    expect([i.numerator, i.denominator]).toEqual([2, 5]);
    expect(val([pk("a", ["zod"]), ...bucket("a", "http", 5, 2), ...go], "cmd")).toBeUndefined();
  });

  it("is gated per language: a library imported only by Python files gives no JS bucket", () => {
    const py = src("packages/b/m.py", "import pydantic", true, ["pydantic"]);
    expect(val([pk("a"), pk("b"), py, ...bucket("a", "http", 6, 0)], "http")).toBeUndefined();
  });

  it("a Python bucket is measured when a Python file imports a catalogued library", () => {
    const py = (n: number, lib: boolean) => src(`packages/a/api/p${n}.py`, "x", true, lib ? ["pydantic"] : []);
    const i = val([pk("a"), ...Array.from({ length: 5 }, (_, n) => py(n, n < 2))], "api")!;
    expect([i.numerator, i.denominator]).toEqual([2, 5]);
  });
});
