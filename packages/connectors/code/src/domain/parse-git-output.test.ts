import { describe, expect, it } from "vitest";

import {
  isRegularFileMode,
  parseDiffNameStatus,
  parseLsTreeOutput,
  parseSingleLsTreeMode,
} from "./parse-git-output.js";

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

  it("parses a typechange (T) line — NOT suppressed by --no-renames, unlike R/C", () => {
    // A regular file replaced by a symlink (or vice versa) reports as `T`,
    // a real status distinct from A/M/D that `--no-renames` does nothing to
    // suppress. Dropping it silently (as this parser once did) leaves a
    // stale document indexed forever after such a typechange.
    const output = "T\tsrc/now-a-symlink.ts";

    expect(parseDiffNameStatus(output)).toEqual([{ status: "T", path: "src/now-a-symlink.ts" }]);
  });

  it("ignores entries whose status is not A, M, D, or T", () => {
    // `R` (rename) shouldn't appear given `--no-renames`, but the parser
    // must still defend against it rather than passing it through.
    const output = ["R\trenamed-from.ts", "A\tsrc/new.ts"].join("\n");

    expect(parseDiffNameStatus(output)).toEqual([{ status: "A", path: "src/new.ts" }]);
  });
});

describe("parseSingleLsTreeMode", () => {
  it("returns the mode of a single-path ls-tree lookup", () => {
    expect(parseSingleLsTreeMode("100644 blob aaaa111\tsrc/file.ts")).toBe("100644");
  });

  it("returns the symlink mode when the path is now a symlink", () => {
    expect(parseSingleLsTreeMode("120000 blob bbbb222\tsrc/file.ts")).toBe("120000");
  });

  it("returns null for empty output (path doesn't exist at that ref)", () => {
    expect(parseSingleLsTreeMode("")).toBeNull();
  });
});

describe("isRegularFileMode", () => {
  it("accepts both regular-file modes", () => {
    expect(isRegularFileMode("100644")).toBe(true);
    expect(isRegularFileMode("100755")).toBe(true);
  });

  it("rejects a symlink mode", () => {
    expect(isRegularFileMode("120000")).toBe(false);
  });

  it("rejects a submodule gitlink mode", () => {
    expect(isRegularFileMode("160000")).toBe(false);
  });

  it("rejects null (path missing at that ref)", () => {
    expect(isRegularFileMode(null)).toBe(false);
  });
});
