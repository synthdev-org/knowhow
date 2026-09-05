import { describe, expect, it } from "vitest";

import { normalizeConfluenceStorageHtml } from "./normalize-html.js";

describe("normalizeConfluenceStorageHtml", () => {
  it("drops a noise-listed macro entirely, including its body", () => {
    const html = `<p>Intro</p><ac:structured-macro ac:name="toc"><ac:parameter ac:name="maxLevel">2</ac:parameter></ac:structured-macro><p>Body</p>`;

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).not.toContain("maxLevel");
    expect(result).not.toContain("ac:structured-macro");
    expect(result).toContain("<p>Intro</p>");
    expect(result).toContain("<p>Body</p>");
  });

  it("unwraps a content-bearing macro's rich-text-body, keeping its content", () => {
    const html =
      '<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Heads up</p></ac:rich-text-body></ac:structured-macro>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Heads up</p>");
  });

  it("converts a plain-text-body CDATA code macro into a pre/code block", () => {
    const html =
      '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[const x = 1;]]></ac:plain-text-body></ac:structured-macro>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<pre><code>const x = 1;</code></pre>");
  });

  it("drops a self-closing macro with no body", () => {
    const html = '<p>Before</p><ac:structured-macro ac:name="jira" ac:schema-version="1" />  <p>After</p>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).not.toContain("ac:structured-macro");
    expect(result).toContain("<p>Before</p>");
    expect(result).toContain("<p>After</p>");
  });

  it("unwraps layout scaffolding tags while preserving inner content", () => {
    const html =
      "<ac:layout><ac:layout-section ac:type=\"two_equal\"><ac:layout-cell><p>Left</p></ac:layout-cell><ac:layout-cell><p>Right</p></ac:layout-cell></ac:layout-section></ac:layout>";

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Left</p><p>Right</p>");
  });

  it("strips resource-identifier tags (attachments/user refs) entirely", () => {
    const html = '<p>See <ri:attachment ri:filename="diagram.png" /> attached, cc <ri:user ri:userkey="abc" /></p>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).not.toContain("ri:attachment");
    expect(result).not.toContain("ri:user");
    expect(result).toContain("<p>See");
  });

  it("does not let a self-closing macro's '>' greedily consume content up to a LATER paired macro's close tag", () => {
    const html =
      '<ac:structured-macro ac:name="jira" ac:schema-version="1" /><p>Keep me</p>' +
      '<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Also keep me</p></ac:rich-text-body></ac:structured-macro>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toContain("<p>Keep me</p>");
    expect(result).toContain("<p>Also keep me</p>");
  });

  it("leaves ordinary HTML untouched", () => {
    const html = "<h1>Title</h1><p>Paragraph with a <a href=\"https://example.com\">link</a>.</p><ul><li>One</li></ul>";

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe(html);
  });

  it.each(["toc", "panel-navigation", "livesearch", "recently-updated", "children", "gallery", "jira", "roadmap"])(
    "drops noise macro '%s' entirely, discarding rich-text-body content it would otherwise keep",
    (name) => {
      const html = `<ac:structured-macro ac:name="${name}"><ac:rich-text-body><p>hidden</p></ac:rich-text-body></ac:structured-macro>`;

      const result = normalizeConfluenceStorageHtml(html);

      expect(result).toBe("");
    },
  );

  it("trims leading and trailing whitespace from the final output", () => {
    const html = "\n\n<p>Hi</p>\n\n";

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Hi</p>");
  });

  it("collapses runs of 3+ newlines down to exactly two, leaving a single newline between elements untouched", () => {
    const html = "<p>A</p>\n<p>B</p>\n\n\n\n<p>C</p>";

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>A</p>\n<p>B</p>\n\n<p>C</p>");
  });

  it("unwraps a paired macro even with multiple whitespace characters before ac:name", () => {
    const html =
      '<ac:structured-macro  ac:name="info"><ac:rich-text-body><p>Multi-space</p></ac:rich-text-body></ac:structured-macro>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Multi-space</p>");
  });

  it("unwraps a paired macro that has additional attributes after ac:name", () => {
    const html =
      '<ac:structured-macro ac:name="info" ac:schema-version="1"><ac:rich-text-body><p>Versioned</p></ac:rich-text-body></ac:structured-macro>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Versioned</p>");
  });

  it("drops a self-closing macro even with multiple whitespace characters before ac:name", () => {
    const html = '<p>Before</p><ac:structured-macro  ac:name="jira" />  <p>After</p>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Before</p>  <p>After</p>");
  });

  it("recognizes a plain-text-body CDATA block even with whitespace/newlines around the CDATA markers", () => {
    const html =
      '<ac:structured-macro ac:name="code"><ac:plain-text-body>\n<![CDATA[const x = 1;]]>\n</ac:plain-text-body></ac:structured-macro>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<pre><code>const x = 1;</code></pre>");
  });

  it("HTML-escapes angle brackets and ampersands in a CDATA code block so the output stays well-formed HTML", () => {
    const html =
      '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[if (a < b && b > 0) { const m: Map<string, number> = new Map(); }]]></ac:plain-text-body></ac:structured-macro>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe(
      "<pre><code>if (a &lt; b &amp;&amp; b &gt; 0) { const m: Map&lt;string, number&gt; = new Map(); }</code></pre>",
    );
  });

  it("returns an empty string for a content-bearing macro whose body has neither rich-text-body nor plain-text-body", () => {
    const html = '<ac:structured-macro ac:name="info"><ac:parameter ac:name="foo">bar</ac:parameter></ac:structured-macro>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("");
  });

  it("strips a self-closing resource identifier tag with no attributes", () => {
    const html = "<p>Before</p><ri:page/><p>After</p>";

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Before</p><p>After</p>");
  });

  it("strips a self-closing resource identifier tag with a single-character tag name and attributes", () => {
    const html = '<p>Before</p><ri:a foo="1" /><p>After</p>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Before</p><p>After</p>");
  });

  it("strips a paired resource identifier tag (open+close) including multi-line body content", () => {
    const html = '<p>Before</p><ri:page ri:content-title="Some Page">\nSome Value\n</ri:page><p>After</p>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Before</p><p>After</p>");
  });

  it("strips a paired resource identifier tag with no attributes", () => {
    const html = "<p>Before</p><ri:page>Some Value</ri:page><p>After</p>";

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Before</p><p>After</p>");
  });

  it("unwraps a paired macro nested inside another paired macro's rich-text-body without losing surrounding content", () => {
    const html =
      '<ac:structured-macro ac:name="expand"><ac:rich-text-body><p>See details:</p>' +
      '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[const x = 1;]]></ac:plain-text-body></ac:structured-macro>' +
      "<p>End</p></ac:rich-text-body></ac:structured-macro>";

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>See details:</p><pre><code>const x = 1;</code></pre><p>End</p>");
  });

  it("drops a noise macro nested inside a content-bearing macro, keeping the outer macro's other content", () => {
    const html =
      '<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Before</p>' +
      '<ac:structured-macro ac:name="toc"><ac:parameter ac:name="maxLevel">2</ac:parameter></ac:structured-macro>' +
      "<p>After</p></ac:rich-text-body></ac:structured-macro>";

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Before</p><p>After</p>");
  });

  it("strips a paired resource identifier tag with a single-character tag name and attributes", () => {
    const html = '<p>Before</p><ri:a foo="1">Some Value</ri:a><p>After</p>';

    const result = normalizeConfluenceStorageHtml(html);

    expect(result).toBe("<p>Before</p><p>After</p>");
  });
});
