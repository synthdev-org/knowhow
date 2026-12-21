import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { configLayoutModule } from "./config-layout.js";
import { findTemplate } from "./module.js";
import { envReadSites } from "./shared.js";
import { testContext } from "./test-context.js";

const f = (path: string, content = "export const x = 1;\n", parsed = true): RepoFile => ({ path, language: "typescript", content, ...(parsed ? { analysis: { units: [], imports: [] } as never } : {}) });
const pkg = (name: string): RepoFile => ({ path: `packages/${name}/package.json`, language: "json", content: JSON.stringify({ name }) });
const read = (name: string): string => `export const v = process.env.${name};\n`;
const run = (files: RepoFile[]) => Object.fromEntries(configLayoutModule.measure(testContext(files)).map((i) => [i.id, i]));

describe("config-layout", () => {
  it.each<[string, RepoFile[], [number, number], [number, number]]>([
    ["reads in a config.ts file", [pkg("a"), f("packages/a/src/config.ts", read("A_X"))], [1, 1], [1, 1]],
    ["a read in main.ts is an exception", [pkg("a"), f("packages/a/src/config.ts", read("A_X")), f("packages/a/src/main.ts", read("A_Y"))], [1, 2], [1, 1]],
    ["a config directory counts", [pkg("a"), f("packages/a/src/config/load.ts", read("A_X"))], [1, 1], [1, 1]],
    ["a tool config (vitest.config.ts) is not a config file", [pkg("a"), f("packages/a/vitest.config.ts", read("A_X"))], [0, 1], [0, 1]],
    ["a config directory deeper than 3 does not count for the package", [pkg("a"), f("packages/a/src/x/y/config/z.ts", read("A_X"))], [1, 1], [0, 1]],
    ["settings and env stems", [pkg("a"), f("packages/a/src/settings.ts", read("A_X")), pkg("b"), f("packages/b/src/env.ts", read("B_X"))], [2, 2], [2, 2]],
    ["a test file is not counted", [pkg("a"), f("packages/a/src/config.test.ts", read("A_X")), f("packages/a/src/main.ts", read("A_Y"))], [0, 1], [0, 1]],
  ])("%s", (_n, files, reads, pkgs) => {
    const out = run(files);
    expect([out["env:reads-in-config-files"]!.numerator, out["env:reads-in-config-files"]!.denominator]).toEqual(reads);
    expect([out["config:packages-with-config-file"]!.numerator, out["config:packages-with-config-file"]!.denominator]).toEqual(pkgs);
  });

  it("gives no item when nothing reads the environment, and ignores dynamic reads", () => {
    expect(run([pkg("a"), f("packages/a/src/main.ts")])).toEqual({});
    expect(run([pkg("a"), f("packages/a/src/config.ts", "const k = process.env[name];\n")])).toEqual({});
  });

  it("lists non-config sites as the exceptions", () => {
    const out = run([pkg("a"), f("packages/a/src/main.ts", read("A_Y")), f("packages/a/src/config.ts", read("A_X"))]);
    expect(out["env:reads-in-config-files"]!.examples).toEqual(["packages/a/src/main.ts"]);
  });

  it("is order-independent", () => {
    const files = [pkg("a"), pkg("b"), f("packages/a/src/config.ts", read("A_X")), f("packages/b/src/main.ts", read("B_X")), f("packages/b/src/config/c.ts", read("B_Y"))];
    expect(configLayoutModule.measure(testContext([...files].reverse()))).toEqual(configLayoutModule.measure(testContext(files)));
  });

  it("matches a brute-force recount on a small fixture", () => {
    const files = [pkg("a"), pkg("b"), pkg("c"), f("packages/a/src/config.ts", read("A_X") + read("A_Z")), f("packages/b/src/main.ts", read("B_X")), f("packages/c/src/config/c.ts", read("C_X")), f("packages/c/src/app.ts", read("C_Y"))];
    const ctx = testContext(files);
    const sites = [...envReadSites(ctx.view.sources, ctx.units)].filter((s) => s.name !== null);
    const brute = sites.filter((s) => /\/config\.ts$|\/config\//.test(s.path)).length;
    const out = run(files);
    expect(out["env:reads-in-config-files"]).toMatchObject({ numerator: brute, denominator: sites.length });
    expect(out["config:packages-with-config-file"]).toMatchObject({ numerator: 2, denominator: 3, examples: ["packages/b"] });
  });

  it("excludes a parse-failed file from nothing it needs the parse for, and never throws on an over-long hostile line", () => {
    const hostile = `${"x".repeat(50_000)}process.env.A_X\n`;
    expect(() => run([pkg("a"), f("packages/a/src/main.ts", hostile, false), f("packages/a/src/config.ts", read("A_Y"), false)])).not.toThrow();
    expect(run([pkg("a"), f("packages/a/src/config.ts", read("A_Y"), false)])["env:reads-in-config-files"]).toMatchObject({ numerator: 1, denominator: 1 });
  });

  it("does not let a hostile package name reach an example unescaped by the module (examples are paths; the renderer escapes)", () => {
    const out = run([pkg("a"), f("packages/a/src/ma\u202ein.ts", read("A_X"))]);
    expect(out["env:reads-in-config-files"]!.examples).toHaveLength(1);
  });

  it("has a template for every item it emits", () => {
    for (const id of ["env:reads-in-config-files", "config:packages-with-config-file"]) expect(findTemplate(configLayoutModule.templates, id)).toBeDefined();
  });
});

describe("template discoverability (FLAG-7)", () => {
  it.each<[string, boolean]>([
    ["config:packages-with-config-file", false], // the numerator is a path fact
    ["env:reads-in-config-files", true], // needs the text of every read
  ])("%s has nonDiscoverable=%s", (id, want) => expect(findTemplate(configLayoutModule.templates, id)!.template.nonDiscoverable).toBe(want));
});
