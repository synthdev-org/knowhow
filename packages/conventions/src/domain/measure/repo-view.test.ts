import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { buildRepoView } from "./repo-view.js";

const parsed = { units: [], imports: [] };
const f = (path: string, content: string | undefined, analysis?: RepoFile["analysis"]): RepoFile => ({ path, language: "typescript", ...(content !== undefined ? { content } : {}), ...(analysis ? { analysis } : {}) });
const roots = new Set(["packages/a"]);

describe("buildRepoView", () => {
  const files = [
    f("packages/a/src/domain/z.ts", "export const z = 1;\n// a comment\nconst y = 2;", parsed),
    f("packages/a/src/adapters/broken.ts", "export const = ;"),
    f("packages/a/src/domain/z.test.ts", "it()", parsed),
    f("packages/a/src/test-support.ts", "export const s = 1;", parsed),
    f("scripts/tool.ts", "x", parsed),
  ];

  it("sorts files and splits them into sources, parsed sources, tests and test support", () => {
    const v = buildRepoView([...files].reverse(), roots);
    expect(v.files.map((x) => x.path)).toEqual([...files.map((x) => x.path)].sort());
    expect(v.sources.map((x) => x.path)).toContain("packages/a/src/adapters/broken.ts");
    expect(v.parsedSources.map((x) => x.path)).not.toContain("packages/a/src/adapters/broken.ts"); // a parse-failed file is excluded from M
    expect(v.tests.map((x) => x.path)).toEqual(["packages/a/src/domain/z.test.ts"]);
    expect(v.testSupport.map((x) => x.path)).toEqual(["packages/a/src/domain/z.test.ts", "packages/a/src/test-support.ts"]);
  });

  it("gives a file's unit and directory role, null outside any package", () => {
    const v = buildRepoView(files, roots);
    expect([v.unitOf("packages/a/src/domain/z.ts"), v.roleOf("packages/a/src/domain/z.ts")]).toEqual(["packages/a", "domain"]);
    expect([v.unitOf("scripts/tool.ts"), v.roleOf("scripts/tool.ts")]).toEqual([null, null]);
  });

  it("splits each file once: the same array comes back, comment lines are dropped, and an over-cap file has no lines", () => {
    const v = buildRepoView([...files, f("packages/a/src/big.ts", "x".repeat(1_000_001))], roots);
    const z = files[0]!;
    const first = v.linesOf(z);
    expect(first).toEqual(["export const z = 1;", "const y = 2;"]);
    expect(v.linesOf(z)).toBe(first);
    expect(v.linesOf(f("packages/a/src/big.ts", "x".repeat(1_000_001)))).toEqual([]);
    expect(v.linesOf(f("packages/a/src/none.ts", undefined))).toEqual([]);
  });

  it("memoizes text specifiers", () => {
    const v = buildRepoView([f("packages/a/src/i.ts", 'import "side-effect";', parsed)], roots);
    const file = v.files[0]!;
    expect(v.specifiersOf(file)).toEqual(["side-effect"]);
    expect(v.specifiersOf(file)).toBe(v.specifiersOf(file));
  });
});
