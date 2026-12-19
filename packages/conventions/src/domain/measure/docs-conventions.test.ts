import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { extractFrameworks } from "../extract-frameworks.js";
import { docsConventionsModule as mod } from "./docs-conventions.js";
import { testContext } from "./test-context.js";

const f = (path: string, content = "x"): RepoFile => ({ path, language: path.endsWith(".ts") ? "typescript" : "", content });
const run = (files: RepoFile[]) => mod.measure(testContext(files));
const get = (files: RepoFile[], id: string) => run(files).find((i) => i.id === id);
const pkg = (n: string) => [f(`packages/${n}/package.json`, `{"name":"${n}"}`), f(`packages/${n}/src/a.ts`)];

describe("docs:adr-files-with-numeric-prefix", () => {
  it.each([
    ["mixed", ["docs/adr/0001-a.md", "docs/adr/0002-b.md", "docs/adr/README.md", "docs/adr/notes.md"], 2, 4],
    ["alternate dirs and separators", ["adr/001_a.md", "doc/adr/00012-b.md", "docs/decisions/12345-c.md"], 3, 3],
    ["too-short and too-long prefix", ["docs/adr/01-a.md", "docs/adr/123456-b.md"], 0, 2],
    ["nested subdir files and non-markdown ignored", ["docs/adr/sub/0001-a.md", "docs/adr/0001-a.txt", "docs/other/0001-a.md"], undefined, undefined],
    ["a package-local adr dir counts", ["packages/a/docs/adr/0001-x.md"], 1, 1],
  ])("%s", (_n, paths, n, m) => {
    const it_ = get(paths.map((p) => f(p)), "docs:adr-files-with-numeric-prefix");
    expect(it_?.numerator).toBe(n);
    expect(it_?.denominator).toBe(m);
  });

  it("emits the item with a tiny sample so vacuity (M < 3) can suppress it, and none for no ADR dir", () => {
    expect(get([f("docs/adr/0001-a.md")], "docs:adr-files-with-numeric-prefix")?.denominator).toBe(1);
    expect(get([f("README.md")], "docs:adr-files-with-numeric-prefix")).toBeUndefined();
  });

  it("matches a brute-force recount and is order independent", () => {
    const files = ["0001-a.md", "0002-b.md", "x.md", "0003_c.md", "9-d.md"].map((n) => f(`docs/adr/${n}`));
    const brute = files.filter((x) => /^docs\/adr\/\d{3,5}[-_]/.test(x.path)).length;
    expect(get(files, "docs:adr-files-with-numeric-prefix")?.numerator).toBe(brute);
    expect(run([...files].reverse())).toEqual(run(files));
  });

  it("copes with a hostile and a very long file name without throwing", () => {
    const long = `docs/adr/${"9".repeat(50_000)}.md`;
    expect(() => run([f(long), f("docs/adr/0001-<script>.md")])).not.toThrow();
  });
});

describe("docs:packages-with-agent-file", () => {
  it("counts packages with a CLAUDE.md or AGENTS.md at their root", () => {
    const files = [...pkg("a"), ...pkg("b"), ...pkg("c"), f("packages/a/CLAUDE.md"), f("packages/b/AGENTS.md"), f("packages/c/docs/CLAUDE.md")];
    const r = get(files, "docs:packages-with-agent-file");
    expect([r?.numerator, r?.denominator]).toEqual([2, 3]);
    expect(r?.examples).toEqual(["packages/a", "packages/b"]);
  });

  it("excludes test-only packages from M and gives no item without source", () => {
    const files = [...pkg("a"), f("packages/t/package.json", `{"name":"t"}`), f("packages/t/src/a.test.ts")];
    expect(get(files, "docs:packages-with-agent-file")?.denominator).toBe(1);
    expect(get([f("README.md")], "docs:packages-with-agent-file")).toBeUndefined();
  });

  it("does not count a parse-failed package differently: M is by source presence, and the root package uses the root file", () => {
    const files = [f("package.json", `{"name":"root"}`), f("src/a.ts"), f("CLAUDE.md")];
    const r = get(files, "docs:packages-with-agent-file");
    expect([r?.numerator, r?.denominator]).toEqual([1, 1]);
  });
});

describe("framework probes", () => {
  it.each([
    ["CLAUDE.md", "agent-instructions"],
    ["packages/a/AGENTS.md", "agent-instructions"],
    [".cursor/rules/x.mdc", "agent-instructions"],
    [".github/copilot-instructions.md", "agent-instructions"],
    ["docs/adr/0001-a.md", "adr-directory"],
    ["docs/specs/s.md", "docs/specs"],
    ["docs/rules/r.md", "docs/rules"],
    ["CONTRIBUTING.md", "contributing"],
    ["CHANGELOG.md", "changelog"],
  ])("%s is a docs presence proof", (path, name) => {
    const r = extractFrameworks([{ path, language: "", content: undefined }], mod.frameworkProbes);
    expect(r.frameworks.filter((x) => x.kind === "docs")).toEqual([{ kind: "docs", name, proofPath: path }]);
  });

  it("gives no evidence for an unrelated file", () => {
    expect(extractFrameworks([{ path: "docs/guide.md", language: "" }], mod.frameworkProbes).frameworks.some((x) => x.kind === "docs")).toBe(false);
  });
});
