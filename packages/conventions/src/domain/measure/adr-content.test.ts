import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { MAX_ADR_FILES } from "../caps.js";
import { adrContentModule as mod } from "./adr-content.js";
import { testContext } from "./test-context.js";

const f = (path: string, content = ""): RepoFile => ({ path, language: "", content });
const run = (files: RepoFile[]) => mod.measure(testContext(files));
const ID = "docs:adr-files-with-status-section";
const get = (files: RepoFile[]) => run(files).find((i) => i.id === ID);

describe("docs:adr-files-with-status-section", () => {
  it.each([
    ["## Status heading", "# 1. X\n\n## Status\n\nAccepted\n", true],
    ["Status: line", "# X\nStatus: accepted\n", true],
    ["bold status line", "# X\n**Status**: proposed\n", true],
    ["yaml-style lowercase", "---\nstatus: accepted\n---\n", true],
    ["level-1 title is not a section", "# Status\n\ntext\n", false],
    ["the word in prose is not a section", "The status of this is unclear.\n", false],
    ["status past 8000 chars is not read", `${"a".repeat(8_100)}\n## Status\n`, false],
    ["CRLF line endings", "# X\r\n## Status\r\nok\r\n", true],
    ["empty file", "", false],
  ])("%s", (_n, content, ok) => {
    const files = [f("docs/adr/0001-a.md", content), f("docs/adr/0002-b.md", "no"), f("docs/adr/0003-c.md", "no")];
    expect(get(files)?.numerator).toBe(ok ? 1 : 0);
    expect(get(files)?.denominator).toBe(3);
  });

  it("counts markdown directly in ADR dirs only, in alternate dirs, and gives no item otherwise", () => {
    const files = [f("adr/1.md", "Status: a"), f("doc/adr/2.md", "Status: a"), f("docs/decisions/3.md", "Status: a"), f("docs/adr/sub/4.md", "Status: a"), f("docs/adr/5.txt", "Status: a"), f("docs/other/6.md", "Status: a")];
    expect([get(files)?.numerator, get(files)?.denominator]).toEqual([3, 3]);
    expect(get([f("README.md", "Status: a")])).toBeUndefined();
  });

  it("emits a tiny sample so vacuity (M < 3) can suppress it", () => {
    expect(get([f("docs/adr/0001-a.md", "## Status")])?.denominator).toBe(1);
  });

  it("matches a brute-force recount, lists examples sorted, and is order independent", () => {
    const files = ["a", "b", "c", "d", "e"].map((n, i) => f(`docs/adr/000${i}-${n}.md`, i % 2 ? "## Status\nx" : "text"));
    const brute = files.filter((x) => /^#{2,6}\s+status/im.test(x.content ?? "")).length;
    expect(get(files)?.numerator).toBe(brute);
    expect(get(files)?.examples).toEqual(["docs/adr/0001-b.md", "docs/adr/0003-d.md"]);
    expect(run([...files].reverse())).toEqual(run(files));
  });

  it("caps the files read at MAX_ADR_FILES", () => {
    const files = Array.from({ length: MAX_ADR_FILES + 20 }, (_, i) => f(`docs/adr/${String(i).padStart(5, "0")}-x.md`, "## Status"));
    expect(get(files)?.denominator).toBe(MAX_ADR_FILES);
  });

  it("copes with a hostile name and an adversarial very long line without throwing", () => {
    const files = [f("docs/adr/0001-<script>.md", "x".repeat(2_000_000)), f("docs/adr/0002-b.md", `${"#".repeat(7_000)} Status`)];
    expect(() => run(files)).not.toThrow();
  });

  it("is not affected by a parse-failed source file elsewhere", () => {
    const files = [{ path: "src/a.ts", language: "typescript", content: "export {{{" }, f("docs/adr/0001-a.md", "## Status")];
    expect(get(files)?.denominator).toBe(1);
  });

  it("renders with the Status template", () => {
    expect(mod.templates[0]?.match).toBe(ID);
    expect(mod.readPaths?.test("docs/adr/0001-a.md")).toBe(true);
    expect(mod.readPaths?.test("docs/adr/sub/0001-a.md")).toBe(false);
  });
});
