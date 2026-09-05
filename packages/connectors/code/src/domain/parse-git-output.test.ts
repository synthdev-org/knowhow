import { describe, expect, it } from "vitest";

import { parseDiffNameStatus, parseLsTreeOutput } from "./parse-git-output.js";

describe("parseLsTreeOutput", () => {
  it("keeps only blob entries, dropping submodule gitlinks", () => {
    const output = [
      "100644 blob aaaa111\tREADME.md",
      "100644 blob bbbb222\tsrc/index.ts",
      "160000 commit cccc333\tvendor/some-submodule",
      "",
    ].join("\n");

    expect(parseLsTreeOutput(output)).toEqual([{ path: "README.md" }, { path: "src/index.ts" }]);
  });

  it("handles a path containing spaces (only the first tab is the delimiter)", () => {
    const output = "100644 blob aaaa111\tsrc/my file.ts";
    expect(parseLsTreeOutput(output)).toEqual([{ path: "src/my file.ts" }]);
  });

  it("returns an empty array for empty output", () => {
    expect(parseLsTreeOutput("")).toEqual([]);
  });

  it("ignores a malformed line that has no tab character", () => {
    // No tab anywhere in the line, so it can never carry a `<meta>\t<path>`
    // split. Chosen so that naively slicing off the last character (as an
    // off-by-one on the "no tab found" check would do) would coincidentally
    // make the metadata look like a blob entry — the parser must still
    // produce nothing for it.
    expect(parseLsTreeOutput("xxxxx blobY")).toEqual([]);
  });

  it("trims leading whitespace from the mode/type/sha segment before splitting it", () => {
    const output = "  100644 blob aaaa111\tREADME.md";
    expect(parseLsTreeOutput(output)).toEqual([{ path: "README.md" }]);
  });

  it("derives the type/sha metadata only from the text before the tab, not after", () => {
    // Only one word before the tab, so there is no valid `<mode> <type> <sha>`
    // triple to read a type from — even though the text after the tab
    // happens to contain the word "blob".
    expect(parseLsTreeOutput("typeword\tblob Y")).toEqual([]);
  });

  it("collapses consecutive whitespace between the mode, type, and sha fields", () => {
    const output = "100644  blob   aaaa111\tREADME.md";
    expect(parseLsTreeOutput(output)).toEqual([{ path: "README.md" }]);
  });

  it("drops a symlink even though git reports it as type 'blob'", () => {
    // A symlink is stored as a blob too — mode 120000 is the ONLY signal
    // that distinguishes it from a real file. Without filtering on mode,
    // this symlink would be indexed with its link-target string as content.
    const output = [
      "100644 blob aaaa111\tREADME.md",
      "120000 blob bbbb222\tdocs/latest.md",
      "",
    ].join("\n");

    expect(parseLsTreeOutput(output)).toEqual([{ path: "README.md" }]);
  });
});

describe("parseDiffNameStatus", () => {
  it("parses added, modified, and deleted lines", () => {
    const output = ["A\tsrc/new.ts", "M\tsrc/existing.ts", "D\told.ts", ""].join("\n");

    expect(parseDiffNameStatus(output)).toEqual([
      { status: "A", path: "src/new.ts" },
      { status: "M", path: "src/existing.ts" },
      { status: "D", path: "old.ts" },
    ]);
  });

  it("returns an empty array for empty output", () => {
    expect(parseDiffNameStatus("")).toEqual([]);
  });

  it("ignores entries whose status is not A, M, or D", () => {
    // `R` (rename) shouldn't appear given `--no-renames`, but the parser
    // must still defend against it rather than passing it through.
    const output = ["R\trenamed-from.ts", "A\tsrc/new.ts"].join("\n");

    expect(parseDiffNameStatus(output)).toEqual([{ status: "A", path: "src/new.ts" }]);
  });
});
