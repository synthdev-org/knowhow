// Unit tests for markdown-to-confluence-storage.ts (docs/plans/
// plan-complete-wiki.md Phase 5). The security-load-bearing case is
// "escapes a hostile Confluence storage-format-shaped payload" below — the
// actual injection-class test the plan calls for, not merely a
// well-formedness check.

import { describe, expect, it } from "vitest";

import { markdownToConfluenceStorage, MICROMARK_HTML_OPTIONS } from "./markdown-to-confluence-storage.js";

/** Minimal stack-based tag-balance checker for an XHTML fragment — proves
 *  every opening tag has a matching, correctly-nested closing tag (or is a
 *  self-closed/void element), without pulling in a real XML/DOM parser
 *  dependency just for this one assertion. Throws on the first mismatch. */
function assertWellFormedXhtmlFragment(fragment: string): void {
  const VOID_ELEMENTS = new Set(["br", "hr", "img"]);
  const tagPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>/g;
  const stack: string[] = [];
  let match: RegExpExecArray | null;
  // eslint-disable-next-line no-cond-assign
  while ((match = tagPattern.exec(fragment))) {
    const [, closing, name, , selfClosing] = match;
    if (closing) {
      const expected = stack.pop();
      if (expected !== name) {
        throw new Error(`markdown-to-confluence-storage: mismatched closing tag </${name}> (expected </${expected ?? "nothing"}>) in: ${fragment}`);
      }
      continue;
    }
    if (selfClosing === "/" || VOID_ELEMENTS.has(name)) {
      continue;
    }
    stack.push(name);
  }
  if (stack.length > 0) {
    throw new Error(`markdown-to-confluence-storage: unclosed tag(s) [${stack.join(", ")}] in: ${fragment}`);
  }
}

describe("markdownToConfluenceStorage — the hard security constraint", () => {
  it("constructs the micromark compiler with allowDangerousHtml and allowDangerousProtocol both pinned false", () => {
    expect(MICROMARK_HTML_OPTIONS.allowDangerousHtml).toBe(false);
    expect(MICROMARK_HTML_OPTIONS.allowDangerousProtocol).toBe(false);
  });

  it("escapes a table cell containing literal Confluence storage-format-shaped markup, never passes it through as live markup", () => {
    const output = markdownToConfluenceStorage("| Col |\n| --- |\n| <ac:structured-macro ac:name=\"evil\"><ac:parameter ac:name=\"x\">y</ac:parameter></ac:structured-macro> |\n");

    expect(output).not.toContain("<ac:structured-macro");
    expect(output).toContain("&lt;ac:structured-macro");
    expect(output).toContain("&lt;/ac:structured-macro&gt;");
  });

  it("escapes a footnote definition containing literal Confluence storage-format-shaped markup, never passes it through as live markup", () => {
    const output = markdownToConfluenceStorage('claim[^evil]\n\n[^evil]: <ac:structured-macro ac:name="evil" />\n');

    expect(output).not.toContain("<ac:structured-macro");
    expect(output).toContain("&lt;ac:structured-macro");
  });

  it("neutralizes a javascript: link protocol rather than emitting a live href", () => {
    const output = markdownToConfluenceStorage("[click me](javascript:alert(1))\n");

    expect(output).not.toContain("javascript:alert");
  });

  it("does not rewrite micromark's neutralized javascript: link (empty href) into an internal page-link macro", () => {
    const output = markdownToConfluenceStorage("[click me](javascript:alert(1))\n");

    expect(output).not.toContain("<ac:link>");
  });

  it("escapes a raw inline HTML tag attempt in the Markdown source, never passes it through", () => {
    const output = markdownToConfluenceStorage("Raw <script>alert(1)</script> attempt\n");

    expect(output).not.toContain("<script>");
    expect(output).toContain("&lt;script&gt;");
  });
});

describe("markdownToConfluenceStorage — construct coverage (each produces a valid storage-format XHTML fragment)", () => {
  it("converts headings", () => {
    const output = markdownToConfluenceStorage("# Title\n\n## Subtitle\n");
    expect(output).toContain("<h1>Title</h1>");
    expect(output).toContain("<h2>Subtitle</h2>");
    assertWellFormedXhtmlFragment(output);
  });

  it("converts paragraphs", () => {
    const output = markdownToConfluenceStorage("First paragraph.\n\nSecond paragraph.\n");
    expect(output).toContain("<p>First paragraph.</p>");
    expect(output).toContain("<p>Second paragraph.</p>");
    assertWellFormedXhtmlFragment(output);
  });

  it("converts unordered and ordered lists", () => {
    const output = markdownToConfluenceStorage("- one\n- two\n\n1. first\n2. second\n");
    expect(output).toContain("<ul>\n<li>one</li>\n<li>two</li>\n</ul>");
    expect(output).toContain("<ol>\n<li>first</li>\n<li>second</li>\n</ol>");
    assertWellFormedXhtmlFragment(output);
  });

  it("converts bold text", () => {
    const output = markdownToConfluenceStorage("**bold text**\n");
    expect(output).toContain("<strong>bold text</strong>");
    assertWellFormedXhtmlFragment(output);
  });

  it("converts inline and fenced code", () => {
    const output = markdownToConfluenceStorage("Use `inline()` code.\n\n```\nfenced block\n```\n");
    expect(output).toContain("<code>inline()</code>");
    expect(output).toContain("<pre><code>fenced block\n</code></pre>");
    assertWellFormedXhtmlFragment(output);
  });

  it("converts a GFM table", () => {
    const output = markdownToConfluenceStorage("| a | b |\n| --- | --- |\n| 1 | 2 |\n");
    expect(output).toContain("<table>");
    expect(output).toContain("<th>a</th>");
    expect(output).toContain("<td>1</td>");
    assertWellFormedXhtmlFragment(output);
  });

  it("converts a GFM footnote definition into an anchor-linked reference list at the end, mirroring display.ts's citationAnchorId convention", () => {
    const output = markdownToConfluenceStorage("A claim.[^src]\n\n[^src]: The supporting source.\n");

    // Inline marker: superscript anchor linking to the reference list below.
    expect(output).toContain('<sup><a href="#cite-fn-src">[1]</a></sup>');
    // Reference list: plain anchor id, no GitHub-specific back-reference
    // markup or aria-only styling classes carried over.
    expect(output).toContain('<div class="footnotes"><ol>\n<li id="cite-fn-src">\n<p>The supporting source.</p>\n</li>\n</ol>\n</div>');
    expect(output).not.toContain("data-footnote-backref");
    expect(output).not.toContain("sr-only");
    assertWellFormedXhtmlFragment(output);
  });

  it("links every occurrence of a footnote referenced more than once to the same reference-list entry", () => {
    const output = markdownToConfluenceStorage("First[^x] and again[^x].\n\n[^x]: Shared source.\n");

    const referenceCount = (output.match(/href="#cite-fn-x"/g) ?? []).length;
    expect(referenceCount).toBe(2);
    expect(output).toContain('<li id="cite-fn-x">');
    assertWellFormedXhtmlFragment(output);
  });

  it("rewrites a bare-slug internal wiki-page link (get-page.ts's renderHubBody/renderFrontDoorBody shape) into Confluence's page-link macro, not a dead relative href", () => {
    const output = markdownToConfluenceStorage("- [Apple](apple)\n- [Blue Berry](blue-berry)\n");

    expect(output).toContain('<ac:link><ri:page ri:content-title="Apple" /></ac:link>');
    expect(output).toContain('<ac:link><ri:page ri:content-title="Blue Berry" /></ac:link>');
    expect(output).not.toContain('href="apple"');
    expect(output).not.toContain('href="blue-berry"');
    assertWellFormedXhtmlFragment(output);
  });

  it("leaves an absolute external URL link as a plain anchor, not a page-link macro", () => {
    const output = markdownToConfluenceStorage("[External](https://example.com)\n");

    expect(output).toContain('<a href="https://example.com">External</a>');
    expect(output).not.toContain("<ac:link>");
    assertWellFormedXhtmlFragment(output);
  });

  it("does not mistake a footnote citation anchor's same-page fragment href for an internal page link", () => {
    const output = markdownToConfluenceStorage("A claim.[^src]\n\n[^src]: The supporting source.\n");

    expect(output).not.toContain("<ac:link>");
  });
});

describe("markdownToConfluenceStorage — well-formedness", () => {
  it("produces well-formed, parseable XHTML for a document combining every construct", () => {
    const doc = [
      "# Title",
      "",
      "A paragraph with **bold**, `code`, and a citation.[^ref]",
      "",
      "- one",
      "- two",
      "",
      "1. first",
      "2. second",
      "",
      "| a | b |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "[^ref]: The source.",
      "",
    ].join("\n");

    const output = markdownToConfluenceStorage(doc);

    expect(() => assertWellFormedXhtmlFragment(output)).not.toThrow();
  });
});
