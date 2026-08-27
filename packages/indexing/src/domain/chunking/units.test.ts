// Unit tests for the per-DocumentFormat unit-splitting strategies
// (plan-phase-2.md "Chunker — per-format strategy": boundary logic).

import { describe, expect, it } from "vitest";
import {
  splitCodeUnits,
  splitHtmlUnits,
  splitIntoUnits,
  splitMarkdownUnits,
  splitPlaintextUnits,
  splitThreadUnits,
} from "./units.js";

describe("splitMarkdownUnits", () => {
  it("splits on blank-line paragraph breaks and forces a boundary at each heading", () => {
    const content = "# Heading One\nSome intro text.\n\nAnother paragraph.\n# Heading Two\nMore text under heading two.";

    expect(splitMarkdownUnits(content)).toEqual([
      "# Heading One\nSome intro text.",
      "Another paragraph.",
      "# Heading Two\nMore text under heading two.",
    ]);
  });

  it("returns no units for empty/whitespace-only content", () => {
    expect(splitMarkdownUnits("")).toEqual([]);
    expect(splitMarkdownUnits("   \n\n  ")).toEqual([]);
  });

  it("returns a single unit when there is no heading or blank line", () => {
    expect(splitMarkdownUnits("just one paragraph of text")).toEqual(["just one paragraph of text"]);
  });

  it("does not treat a '#' occurring mid-line as a heading boundary (pattern is start-of-line anchored)", () => {
    const content = "First paragraph line\nSecond line with # embedded text\nThird line";

    expect(splitMarkdownUnits(content)).toEqual(["First paragraph line\nSecond line with # embedded text\nThird line"]);
  });

  it("recognizes a level-2 '##' heading as a boundary, not just a single '#'", () => {
    expect(splitMarkdownUnits("Intro\n## Heading\nMore")).toEqual(["Intro", "## Heading\nMore"]);
  });

  it("recognizes a heading with more than one space after the '#' as a boundary", () => {
    expect(splitMarkdownUnits("Intro\n#   Heading\nMore")).toEqual(["Intro", "#   Heading\nMore"]);
  });

  it("trims leading whitespace off a paragraph that is flushed by a following heading boundary", () => {
    const content = "Intro\n\n   Indented start\nMore text\n# Heading\nAfter";

    expect(splitMarkdownUnits(content)).toEqual(["Intro", "Indented start\nMore text", "# Heading\nAfter"]);
  });

  it("joins a multi-line paragraph flushed by a heading boundary with newlines, not concatenation", () => {
    const content = "Para line1\nPara line2\n# Heading\nText";

    expect(splitMarkdownUnits(content)).toEqual(["Para line1\nPara line2", "# Heading\nText"]);
  });
});

describe("splitHtmlUnits", () => {
  it("splits on blank-line paragraph breaks and forces a boundary at each heading tag", () => {
    const content = "<h2>Section</h2>\nIntro text.\n\nMore text.\n<h2>Next</h2>\nFinal text.";

    expect(splitHtmlUnits(content)).toEqual([
      "<h2>Section</h2>\nIntro text.",
      "More text.",
      "<h2>Next</h2>\nFinal text.",
    ]);
  });

  it("returns no units for empty content", () => {
    expect(splitHtmlUnits("")).toEqual([]);
  });
});

describe("splitPlaintextUnits", () => {
  it("splits only on blank-line boundaries, ignoring heading-shaped lines", () => {
    const content = "# Not a markdown heading here\nJust text.\n\nSecond paragraph.";

    expect(splitPlaintextUnits(content)).toEqual(["# Not a markdown heading here\nJust text.", "Second paragraph."]);
  });

  it("returns no units for empty content", () => {
    expect(splitPlaintextUnits("   ")).toEqual([]);
  });

  it("treats a whitespace-only line as a paragraph break, not just a literally-empty line", () => {
    expect(splitPlaintextUnits("Para one\n   \nPara two")).toEqual(["Para one", "Para two"]);
  });

  it("trims leading whitespace off a paragraph flushed by a blank-line boundary", () => {
    const content = "Intro\n\n   Blank-triggered indented\nMore\n\nEnd";

    expect(splitPlaintextUnits(content)).toEqual(["Intro", "Blank-triggered indented\nMore", "End"]);
  });

  it("trims leading whitespace off the trailing paragraph with no following blank line", () => {
    expect(splitPlaintextUnits("Intro\n\n   Trailing indented content")).toEqual(["Intro", "Trailing indented content"]);
  });
});

describe("splitCodeUnits", () => {
  it("splits on function-declaration boundaries, keeping blank lines inside a function body intact", () => {
    const content = ["const x = 1;", "", "function foo() {", "  return 1;", "}", "", "function bar() {", "  return 2;", "}"].join(
      "\n",
    );

    expect(splitCodeUnits(content)).toEqual([
      "const x = 1;",
      "function foo() {\n  return 1;\n}",
      "function bar() {\n  return 2;\n}",
    ]);
  });

  it("returns a single unit when no function boundary is present", () => {
    expect(splitCodeUnits("const x = 1;\nconst y = 2;")).toEqual(["const x = 1;\nconst y = 2;"]);
  });

  it("returns no units for empty content", () => {
    expect(splitCodeUnits("")).toEqual([]);
  });

  it("forces a boundary at a class declaration", () => {
    const content = ["const x = 1;", "class Foo {", "  bar() {}", "}"].join("\n");

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "class Foo {\n  bar() {}\n}"]);
  });

  it("forces a boundary at a python 'def' declaration", () => {
    const content = ["x = 1", "def foo():", "    return 1"].join("\n");

    expect(splitCodeUnits(content)).toEqual(["x = 1", "def foo():\n    return 1"]);
  });

  it("forces a boundary at a go 'func' declaration", () => {
    const content = ["var x = 1", "func Foo() int {", "    return 1", "}"].join("\n");

    expect(splitCodeUnits(content)).toEqual(["var x = 1", "func Foo() int {\n    return 1\n}"]);
  });

  it("forces a boundary at a TypeScript interface declaration", () => {
    const content = ["const x = 1;", "interface Foo {", "  bar: string;", "}"].join("\n");

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "interface Foo {\n  bar: string;\n}"]);
  });

  it("forces a boundary at a TypeScript 'type X =' alias declaration", () => {
    const content = ["const x = 1;", "type Foo = string;"].join("\n");

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "type Foo = string;"]);
  });

  it("forces a boundary at a const-arrow-function declaration", () => {
    const content = ["const x = 1;", "const foo = () => {", "  return 1;", "}"].join("\n");

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "const foo = () => {\n  return 1;\n}"]);
  });

  it("forces a boundary at each of public/private/protected class-member lines", () => {
    const content = ["class Foo {", "  public bar() {}", "  private baz() {}", "  protected qux() {}", "}"].join("\n");

    expect(splitCodeUnits(content)).toEqual([
      "class Foo {",
      "public bar() {}",
      "private baz() {}",
      "protected qux() {}\n}",
    ]);
  });

  it("forces a boundary at an 'export async function' declaration (export/default/async prefix combination)", () => {
    const content = ["const x = 1;", "export async function foo() {", "  return 1;", "}"].join("\n");

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "export async function foo() {\n  return 1;\n}"]);
  });

  it("does not treat 'function' appearing mid-line (e.g. inside a comment) as a boundary", () => {
    const content = "const x = 1;\n// calls function() elsewhere\nconst y = 2;";

    expect(splitCodeUnits(content)).toEqual(["const x = 1;\n// calls function() elsewhere\nconst y = 2;"]);
  });

  it("recognizes 'export' followed by more than one space before the declaration keyword", () => {
    const content = "const x = 1;\nexport  function foo() {\n  return 1;\n}";

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "export  function foo() {\n  return 1;\n}"]);
  });

  it("recognizes 'default' followed by more than one space before the declaration keyword", () => {
    const content = "const x = 1;\ndefault  function foo() {\n  return 1;\n}";

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "default  function foo() {\n  return 1;\n}"]);
  });

  it("recognizes 'async' followed by more than one space before the declaration keyword", () => {
    const content = "const x = 1;\nasync  function foo() {\n  return 1;\n}";

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "async  function foo() {\n  return 1;\n}"]);
  });

  it("recognizes a 'type' alias with more than one space before the identifier", () => {
    const content = "const x = 1;\ntype  Foo = string;";

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "type  Foo = string;"]);
  });

  it("recognizes a 'type' alias with no space around the '='", () => {
    const content = "const x = 1;\ntype Foo=string;";

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "type Foo=string;"]);
  });

  it("recognizes a const-arrow-function declaration with more than one space after 'const'", () => {
    const content = "const x = 1;\nconst  foo = () => {\n  return 1;\n}";

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "const  foo = () => {\n  return 1;\n}"]);
  });

  it("recognizes a const-arrow-function declaration with no space around the '='", () => {
    const content = "const x = 1;\nconst foo=() => {\n  return 1;\n}";

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "const foo=() => {\n  return 1;\n}"]);
  });

  it("recognizes a const-arrow-function declaration with no space between '=' and '('", () => {
    const content = "const x = 1;\nconst foo =() => {\n  return 1;\n}";

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "const foo =() => {\n  return 1;\n}"]);
  });

  it("recognizes a const-async-arrow-function declaration with no space between 'async' and '('", () => {
    const content = "const x = 1;\nconst foo = async() => {\n  return 1;\n}";

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "const foo = async() => {\n  return 1;\n}"]);
  });

  it("recognizes a const-async-arrow-function declaration with a space between 'async' and '('", () => {
    const content = "const x = 1;\nconst foo = async () => {\n  return 1;\n}";

    expect(splitCodeUnits(content)).toEqual(["const x = 1;", "const foo = async () => {\n  return 1;\n}"]);
  });
});

describe("splitThreadUnits", () => {
  it("splits blank-line-separated turns (documented judgment call — see units.ts)", () => {
    const content = "Alice: hi\n\nBob: hello back";

    expect(splitThreadUnits(content)).toEqual(["Alice: hi", "Bob: hello back"]);
  });

  it("returns no units for empty content", () => {
    expect(splitThreadUnits("")).toEqual([]);
  });
});

describe("splitIntoUnits", () => {
  it("dispatches markdown to heading-aware splitting", () => {
    expect(splitIntoUnits("markdown", "# H\ntext")).toEqual(["# H\ntext"]);
  });

  it("dispatches plaintext to blank-line-only splitting (headings ignored)", () => {
    expect(splitIntoUnits("plaintext", "# H\ntext")).toEqual(["# H\ntext"]);
    // Confirms plaintext really ignores the heading pattern where markdown wouldn't:
    // both still produce one unit here because there's no blank line to split on,
    // so the distinguishing case is exercised in splitMarkdownUnits/splitPlaintextUnits above.
  });

  it("dispatches each of the five DocumentFormat values without throwing", () => {
    for (const format of ["markdown", "plaintext", "html", "code", "thread"] as const) {
      expect(() => splitIntoUnits(format, "some content")).not.toThrow();
    }
  });

  it("dispatches 'markdown' to markdown's own heading-forced boundary, not the next case's behavior", () => {
    // Distinct from the earlier markdown dispatch test: prior content ensures a heading
    // mid-document actually forces a split, so this fails if the markdown case ever
    // fell through to html's dispatch (which wouldn't recognize '#' as a heading).
    const content = "Intro text\n# Heading\nMore text";

    expect(splitIntoUnits("markdown", content)).toEqual(["Intro text", "# Heading\nMore text"]);
  });

  it("dispatches 'html' to html's own heading-tag-forced boundary, not the next case's behavior", () => {
    const content = "Intro\n<h2>Head</h2>\nMore";

    expect(splitIntoUnits("html", content)).toEqual(["Intro", "<h2>Head</h2>\nMore"]);
  });

  it("dispatches 'code' to code's own function-boundary splitting, not the next case's behavior", () => {
    // No blank line between the two lines below, so this fails if the code case ever
    // fell through to thread's blank-line-only dispatch (which wouldn't split here).
    const content = "const x = 1;\nfunction foo() {\n  return 1;\n}";

    expect(splitIntoUnits("code", content)).toEqual(["const x = 1;", "function foo() {\n  return 1;\n}"]);
  });

  it("throws with the exact unhandled-format message for an unrecognized DocumentFormat value", () => {
    // The exhaustiveness guard is unreachable through the DocumentFormat type at compile
    // time, so this deliberately bypasses the type system to exercise the runtime guard.
    const bogusFormat = "bogus-format" as unknown as Parameters<typeof splitIntoUnits>[0];

    expect(() => splitIntoUnits(bogusFormat, "content")).toThrow(
      "splitIntoUnits: unhandled DocumentFormat bogus-format",
    );
  });
});
