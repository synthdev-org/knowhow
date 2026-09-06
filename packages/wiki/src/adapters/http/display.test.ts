import { describe, expect, it } from "vitest";

import type { AnswerResult, PageContent, SearchResults, StructureTree } from "../../domain/dtos.js";
import type { IngressCredentialParts } from "./edge.js";
import {
  credentialQuerySuffix,
  htmlEscape,
  renderAnswerResultHtml,
  renderLicenseBannerHtml,
  renderLicenseRefusalHtml,
  renderMarkdownToHtml,
  renderNotFoundHtml,
  renderPageHtml,
  renderSearchResultsHtml,
  renderStructureHtml,
} from "./display.js";

const CREDENTIAL: IngressCredentialParts = { ingressKey: "acme", sharedSecret: undefined };
const CREDENTIAL_WITH_SECRET: IngressCredentialParts = { ingressKey: "acme", sharedSecret: "shh" };

describe("htmlEscape", () => {
  it("escapes the five HTML-significant characters", () => {
    expect(htmlEscape(`<script>&"'</script>`)).toBe("&lt;script&gt;&amp;&quot;&#39;&lt;/script&gt;");
  });
});

describe("renderMarkdownToHtml", () => {
  it("renders headings, paragraphs, lists, bold, code, and footnote markers", () => {
    const md = "# Title\n\nSome **bold** and `code` text.\n\n- one\n- two\n\nCited claim.[^chunk:abc]";
    const html = renderMarkdownToHtml(md);

    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<ul><li>one</li><li>two</li></ul>");
    expect(html).toContain('<sup><a href="#cite-chunk-abc">[chunk:abc]</a></sup>');
  });

  it("escapes raw HTML in the source markdown — never emits it unescaped", () => {
    const html = renderMarkdownToHtml("<img src=x onerror=alert(1)>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("renders empty input as an empty string — no stray tags from internal buffers", () => {
    expect(renderMarkdownToHtml("")).toBe("");
  });

  it("joins consecutive non-blank lines of one paragraph with a space, and starts a fresh paragraph after a blank line", () => {
    expect(renderMarkdownToHtml("Foo\nBar\n\nBaz")).toBe("<p>Foo Bar</p>\n<p>Baz</p>");
  });

  it("treats a whitespace-only line as a paragraph separator, same as a fully empty line", () => {
    expect(renderMarkdownToHtml("Foo\n   \nBar")).toBe("<p>Foo</p>\n<p>Bar</p>");
  });

  it("trims leading/trailing whitespace off each line before adding it to a paragraph", () => {
    expect(renderMarkdownToHtml("  Foo")).toBe("<p>Foo</p>");
  });

  it("starts a fresh list after a blank line instead of appending to the previous one", () => {
    expect(renderMarkdownToHtml("- a\n\n- b")).toBe("<ul><li>a</li></ul>\n<ul><li>b</li></ul>");
  });

  it("does not treat a '#' that is not at the start of a line as a heading marker", () => {
    expect(renderMarkdownToHtml("Not a # heading")).toBe("<p>Not a # heading</p>");
  });

  it("supports heading levels 2-6, not just a single '#'", () => {
    expect(renderMarkdownToHtml("### Sub")).toBe("<h3>Sub</h3>");
  });

  it("consumes all whitespace after the '#'s, not just one character", () => {
    expect(renderMarkdownToHtml("#   Multiple Spaces")).toBe("<h1>Multiple Spaces</h1>");
  });

  it("consumes all whitespace after a list marker, not just one character", () => {
    expect(renderMarkdownToHtml("-   Item")).toBe("<ul><li>Item</li></ul>");
  });

  it("does not treat single-underscore _text_ as italics — it is outside this renderer's minimal subset, so callers must not rely on it (overnight-testing scenario 2, 2026-09-04: get-page.ts's retrieval-degraded notice used to rely on this and rendered with literal underscores)", () => {
    expect(renderMarkdownToHtml("_not italic_")).toBe("<p>_not italic_</p>");
  });

  it("renders a bare-slug markdown link as a clickable internal page link, not literal bracket/paren text (bug found by iteration-3 bug-hunting, 2026-09-05: get-page.ts's renderHubBody/renderFrontDoorBody emit exactly this `[Title](slug)` shape for a page's 'Child pages'/'Neighborhoods' list, but this renderer had no link support at all, so every hub and front-door page — the wiki's own navigation entry points — showed unclickable raw markdown syntax instead of links)", () => {
    expect(renderMarkdownToHtml("- [Apple](apple)")).toBe('<ul><li><a href="/wiki/page/apple">Apple</a></li></ul>');
  });

  it("propagates the ingress credential onto an internal markdown link's href, same as every other internal link in this file", () => {
    expect(renderMarkdownToHtml("[Apple](apple)", CREDENTIAL)).toBe('<p><a href="/wiki/page/apple?ingress_key=acme">Apple</a></p>');
  });

  it("leaves an absolute-URL markdown link's href untouched, rather than mis-treating it as an internal page slug", () => {
    expect(renderMarkdownToHtml("[Docs](https://example.com/x)")).toBe('<p><a href="https://example.com/x">Docs</a></p>');
  });

  it("leaves an absolute-path (leading '/') markdown link's href untouched, same as an http(s) URL", () => {
    expect(renderMarkdownToHtml("[Assets](/static/x)")).toBe('<p><a href="/static/x">Assets</a></p>');
  });

  it("does not double-escape a multi-parameter query string in an external link's href (the whole markdown line is already HTML-escaped before the link is extracted, so re-escaping target turns a query string's '&' into '&amp;amp;', which a browser decodes back to the literal '&amp;' instead of the original '&', corrupting the URL)", () => {
    expect(renderMarkdownToHtml("[the docs](https://example.com/path?a=1&b=2)")).toBe(
      '<p><a href="https://example.com/path?a=1&amp;b=2">the docs</a></p>',
    );
  });

  it("does not render a javascript: link as a clickable href — renders it as inert text instead (stored-XSS: PageContent.body/AnswerResult.answer are LLM-synthesized from untrusted ingested content, same threat model as markdown-to-confluence-storage.ts's allowDangerousProtocol:false)", () => {
    expect(renderMarkdownToHtml("[Click here](javascript:alert%281%29)")).toBe("<p>[Click here](javascript:alert%281%29)</p>");
  });

  it("does not render a data: link as a clickable href", () => {
    expect(renderMarkdownToHtml("[Open](data:text/html;base64,abc123)")).toBe("<p>[Open](data:text/html;base64,abc123)</p>");
  });

  it("does not treat a protocol-relative '//host' link as a safe same-origin absolute path — it points at an arbitrary external host and would otherwise render as a trustworthy-looking bare href (a leading '/' alone matched this before it was distinguished from a genuine single-slash absolute path)", () => {
    expect(renderMarkdownToHtml("[Reset your password](//evil.example/phish)")).toBe(
      '<p><a href="/wiki/page/%2F%2Fevil.example%2Fphish">Reset your password</a></p>',
    );
  });

  it("does not treat a '/\\host' link as a safe same-origin absolute path — browsers' URL parser treats a leading backslash as an alias for '/' when detecting the authority component, so this resolves off-origin identically to a '//host' link and must be blocked the same way", () => {
    expect(renderMarkdownToHtml("[Reset your password](/\\evil.example/phish)")).toBe(
      '<p><a href="/wiki/page/%2F%5Cevil.example%2Fphish">Reset your password</a></p>',
    );
  });
});

function samplePage(overrides: Partial<PageContent> = {}): PageContent {
  return {
    ref: "wikipage:1",
    slug: "widgets",
    title: "Widgets",
    body: "All about widgets.",
    citations: [],
    memberEntities: [],
    breadcrumbs: [],
    updatedAt: "2026-07-24T00:00:00.000Z",
    ...overrides,
  };
}

describe("credentialQuerySuffix", () => {
  it("returns an empty string when no credential is given", () => {
    expect(credentialQuerySuffix(undefined)).toBe("");
  });

  it("returns just the ingress_key param when there is no shared secret", () => {
    expect(credentialQuerySuffix(CREDENTIAL)).toBe("?ingress_key=acme");
  });

  it("includes the shared secret when present", () => {
    expect(credentialQuerySuffix(CREDENTIAL_WITH_SECRET)).toBe("?ingress_key=acme&secret=shh");
  });
});

describe("renderPageHtml", () => {
  it("carries the ingress credential forward through the search form and the structure link, so clicking Search or Browse-all-pages doesn't drop auth (regression: these used to be plain hrefs/forms with no credential propagation at all)", () => {
    const html = renderPageHtml(samplePage(), "", CREDENTIAL);
    expect(html).toContain('<input type="hidden" name="ingress_key" value="acme">');
    expect(html).toContain('href="/wiki/structure?ingress_key=acme"');
  });

  it("carries the ingress credential forward through breadcrumb links too", () => {
    const html = renderPageHtml(samplePage({ breadcrumbs: [{ slug: "parent", title: "Parent" }] }), "", CREDENTIAL);
    expect(html).toContain('href="/wiki/page/parent?ingress_key=acme"');
  });

  it("also renders the shared secret as a hidden input when the credential carries one", () => {
    const html = renderPageHtml(samplePage(), "", CREDENTIAL_WITH_SECRET);
    expect(html).toContain('<input type="hidden" name="secret" value="shh">');
  });

  it("renders no hidden credential inputs or credential query params when no credential is given, same as before this behavior existed", () => {
    const html = renderPageHtml(samplePage());
    expect(html).not.toContain("ingress_key");
    expect(html).toContain('href="/wiki/structure"');
  });

  it("renders the page title, body, and a link back to the structure tree", () => {
    const html = renderPageHtml(samplePage());
    expect(html).toContain("<h1>Widgets</h1>");
    expect(html).toContain("All about widgets.");
    expect(html).toContain('href="/wiki/structure"');
  });

  it("renders breadcrumbs as links when present", () => {
    const html = renderPageHtml(samplePage({ breadcrumbs: [{ slug: "parent", title: "Parent" }] }));
    expect(html).toContain('href="/wiki/page/parent"');
    expect(html).toContain("Parent");
  });

  it("renders citations with an anchor id matching the footnote marker's target", () => {
    const html = renderPageHtml(
      samplePage({
        body: "A claim.[^chunk:c1]",
        citations: [{ ref: { type: "chunk", id: "c1" }, title: null, url: null, quote: "the source text", sourceType: null, trustTier: null, epistemicStatus: null }],
      }),
    );
    expect(html).toContain('id="cite-chunk-c1"');
    expect(html).toContain("the source text");
  });

  it("collapses a run of consecutive non-alphanumeric characters in a citation key into a single anchor dash", () => {
    const html = renderPageHtml(
      samplePage({
        citations: [{ ref: { type: "chunk", id: ":a" }, title: null, url: null, quote: "Q", sourceType: null, trustTier: null, epistemicStatus: null }],
      }),
    );
    // key is "chunk" + ":" + ":a" = "chunk::a" — the two adjacent colons must collapse to one dash.
    expect(html).toContain('id="cite-chunk-a"');
    expect(html).not.toContain('id="cite-chunk--a"');
  });

  it("omits the breadcrumb nav entirely when there are no breadcrumbs, rather than an empty/placeholder nav", () => {
    const html = renderPageHtml(samplePage({ breadcrumbs: [] }));
    expect(html).not.toContain("<nav");
    expect(html).toContain("</form>\n\n<h1>");
  });

  it("joins multiple breadcrumbs with ' &raquo; ' between the links", () => {
    const html = renderPageHtml(
      samplePage({
        breadcrumbs: [
          { slug: "a", title: "A" },
          { slug: "b", title: "B" },
        ],
      }),
    );
    expect(html).toContain('<a href="/wiki/page/a">A</a> &raquo; <a href="/wiki/page/b">B</a>');
  });

  it("omits the citations block entirely when there are no citations, rather than an empty/placeholder block", () => {
    const html = renderPageHtml(samplePage({ citations: [] }));
    expect(html).not.toContain('<div class="citations">');
    expect(html).toContain("</article>\n\n<p>");
  });

  it("joins multiple citations with a newline between each list item", () => {
    const html = renderPageHtml(
      samplePage({
        citations: [
          { ref: { type: "chunk", id: "c1" }, title: null, url: null, quote: "Q1", sourceType: null, trustTier: null, epistemicStatus: null },
          { ref: { type: "chunk", id: "c2" }, title: null, url: null, quote: "Q2", sourceType: null, trustTier: null, epistemicStatus: null },
        ],
      }),
    );
    expect(html).toContain('<li id="cite-chunk-c1">chunk:c1 — Q1</li>\n<li id="cite-chunk-c2">chunk:c2 — Q2</li>');
  });
});

describe("renderNotFoundHtml", () => {
  it("mentions the requested slug", () => {
    expect(renderNotFoundHtml("missing-page")).toContain("missing-page");
  });

  it("titles the page 'Not found'", () => {
    expect(renderNotFoundHtml("missing-page")).toContain("<title>Not found</title>");
  });

  it("renders the search box with an empty query by default", () => {
    expect(renderNotFoundHtml("missing-page")).toContain('value=""');
  });

  it("carries the ingress credential forward through the search form and the structure link", () => {
    const html = renderNotFoundHtml("missing-page", "", CREDENTIAL);
    expect(html).toContain('<input type="hidden" name="ingress_key" value="acme">');
    expect(html).toContain('href="/wiki/structure?ingress_key=acme"');
  });
});

describe("renderStructureHtml", () => {
  it("renders a nested list matching the tree shape, each node linking to its page", () => {
    const tree: StructureTree = {
      nodes: [{ slug: "parent", title: "Parent", kind: "hub", children: [{ slug: "child", title: "Child", kind: "entity", children: [] }] }],
    };
    const html = renderStructureHtml(tree);
    expect(html).toContain('href="/wiki/page/parent"');
    expect(html).toContain('href="/wiki/page/child"');
  });

  it("titles the page 'Structure'", () => {
    expect(renderStructureHtml({ nodes: [] })).toContain("<title>Structure</title>");
  });

  it("renders a leaf node (no children) with no nested <ul> at all", () => {
    const html = renderStructureHtml({ nodes: [{ slug: "x", title: "X", kind: "entity", children: [] }] });
    expect(html).toContain('<a href="/wiki/page/x">X</a></li>');
    expect(html).not.toContain("<ul></ul>");
  });

  it("joins a node's children directly adjacent, with no separator between sibling <li> elements", () => {
    const tree: StructureTree = {
      nodes: [
        {
          slug: "p",
          title: "P",
          kind: "hub",
          children: [
            { slug: "c1", title: "C1", kind: "entity", children: [] },
            { slug: "c2", title: "C2", kind: "entity", children: [] },
          ],
        },
      ],
    };
    const html = renderStructureHtml(tree);
    expect(html).toContain('<li><a href="/wiki/page/c1">C1</a></li><li><a href="/wiki/page/c2">C2</a></li>');
  });

  it("joins multiple top-level nodes directly adjacent, with no separator between them", () => {
    const tree: StructureTree = {
      nodes: [
        { slug: "a", title: "A", kind: "hub", children: [] },
        { slug: "b", title: "B", kind: "hub", children: [] },
      ],
    };
    const html = renderStructureHtml(tree);
    expect(html).toContain('<a href="/wiki/page/a">A</a></li><li><a href="/wiki/page/b">B</a>');
  });

  it("carries the ingress credential forward through every node link, including nested children", () => {
    const tree: StructureTree = {
      nodes: [{ slug: "parent", title: "Parent", kind: "hub", children: [{ slug: "child", title: "Child", kind: "entity", children: [] }] }],
    };
    const html = renderStructureHtml(tree, "", CREDENTIAL);
    expect(html).toContain('href="/wiki/page/parent?ingress_key=acme"');
    expect(html).toContain('href="/wiki/page/child?ingress_key=acme"');
  });
});

describe("renderSearchResultsHtml", () => {
  it("renders each result's ref and content/summary", () => {
    const results: SearchResults = {
      results: [
        {
          ref: { type: "chunk", id: "c1" },
          content: "full content",
          score: 0.9,
          factContext: null,
          summary: "a summary",
          matchedExcerpt: null,
          conflictFlag: null,
        },
      ],
    };
    const html = renderSearchResultsHtml("widgets", results);
    expect(html).toContain("chunk:c1");
    expect(html).toContain("a summary");
  });

  it("renders a no-results message for an empty result set", () => {
    const html = renderSearchResultsHtml("nothing", { results: [] });
    expect(html).toContain("No results.");
  });

  it("titles the page 'Search'", () => {
    expect(renderSearchResultsHtml("q", { results: [] })).toContain("<title>Search</title>");
  });

  it("joins multiple results with a newline between each list item", () => {
    const results: SearchResults = {
      results: [
        { ref: { type: "chunk", id: "c1" }, content: "C1", score: 0.5, factContext: null, summary: null, matchedExcerpt: null, conflictFlag: null },
        { ref: { type: "chunk", id: "c2" }, content: "C2", score: 0.4, factContext: null, summary: null, matchedExcerpt: null, conflictFlag: null },
      ],
    };
    const html = renderSearchResultsHtml("q", results);
    expect(html).toContain("<li><strong>chunk:c1</strong><p>C1</p></li>\n<li><strong>chunk:c2</strong><p>C2</p></li>");
  });

  it("renders the given bannerHtml ahead of the page content when supplied", () => {
    const html = renderSearchResultsHtml("q", { results: [] }, "<div>MY BANNER</div>");
    expect(html.indexOf("MY BANNER")).toBeLessThan(html.indexOf("Search results"));
  });

  it("carries the ingress credential forward as a hidden input on the search form, so re-submitting a search doesn't drop auth", () => {
    const html = renderSearchResultsHtml("widgets", { results: [] }, "", CREDENTIAL);
    expect(html).toContain('<input type="hidden" name="ingress_key" value="acme">');
  });
});

describe("renderLicenseBannerHtml", () => {
  it("uses a role=status landmark and names the reason and disable date", () => {
    const html = renderLicenseBannerHtml("expired", new Date("2026-09-01T00:00:00.000Z"));
    expect(html).toContain('role="status"');
    expect(html).toContain("expired");
    expect(html).toContain("2026-09-01");
  });

  it("points self-hosted reasons at the licensing docs, not the admin license page", () => {
    const html = renderLicenseBannerHtml("not_installed", new Date("2026-09-01T00:00:00.000Z"));
    expect(html).toContain("docs.knowhow.dev/self-hosted/licensing");
    expect(html).not.toContain("/admin/license");
  });

  it("points managed-mode reasons at the admin license page, not the licensing docs", () => {
    const html = renderLicenseBannerHtml("subscription_lapsed", new Date("2026-09-01T00:00:00.000Z"));
    expect(html).toContain("/admin/license");
    expect(html).not.toContain("docs.knowhow.dev");
  });

  it("labels the state as a warning in text, not just via color, to satisfy the a11y distinction requirement", () => {
    expect(renderLicenseBannerHtml("expired", new Date("2026-09-01T00:00:00.000Z"))).toContain("License warning");
  });
});

describe("renderLicenseRefusalHtml", () => {
  it("names the reason and offers a remediation pointer for a known reason", () => {
    const html = renderLicenseRefusalHtml("suspended", new Date("2026-07-01T00:00:00.000Z"));
    expect(html).toContain("suspended");
    expect(html).toContain("/admin/license");
  });

  it("labels the state as disabled in text, distinct from the warning banner's own label", () => {
    const html = renderLicenseRefusalHtml("revoked");
    expect(html).toContain("License disabled");
    expect(html).not.toContain("License warning");
  });

  it("does not fabricate a reason when none is known (the refuse_error gate outcome)", () => {
    const html = renderLicenseRefusalHtml(undefined);
    expect(html).toContain("could not be verified");
  });
});

describe("renderAnswerResultHtml", () => {
  it("renders an 'answered' result's Markdown-converted answer and its citation list", () => {
    const result: AnswerResult = {
      status: "answered",
      answer: "Widgets are **great**.[^chunk:c1]",
      citations: [{ ref: { type: "chunk", id: "c1" }, title: "Widget summary", url: null, quote: "the source text", sourceType: null, trustTier: null, epistemicStatus: null }],
    };
    const html = renderAnswerResultHtml("what are widgets", result);

    expect(html).toContain("<strong>great</strong>");
    expect(html).toContain('id="cite-chunk-c1"');
    expect(html).toContain("the source text");
  });

  it("renders an explicit insufficient-evidence message for 'abstained', never a blank page", () => {
    const result: AnswerResult = { status: "abstained", reason: "insufficient_sources" };
    const html = renderAnswerResultHtml("an obscure question", result);

    expect(html).toContain("Insufficient evidence to answer this question.");
    expect(html).not.toContain("<article>");
  });

  it("renders an explicit no-results message for 'no_results', never a blank page", () => {
    const result: AnswerResult = { status: "no_results" };
    const html = renderAnswerResultHtml("nothing in the kb", result);

    expect(html).toContain("No results found.");
    expect(html).not.toContain("<article>");
  });

  it("titles the page 'Ask'", () => {
    expect(renderAnswerResultHtml("q", { status: "no_results" })).toContain("<title>Ask</title>");
  });

  it("renders the Ask form's query into its own distinct /wiki/ask action, separate from the search form", () => {
    const html = renderAnswerResultHtml("my question", { status: "no_results" });
    expect(html).toContain('action="/wiki/ask"');
    expect(html).toContain('value="my question"');
  });

  it("omits the citations block entirely when an 'answered' result has no citations", () => {
    const result: AnswerResult = { status: "answered", answer: "An answer with no citations.", citations: [] };
    const html = renderAnswerResultHtml("q", result);
    expect(html).not.toContain('<div class="citations">');
  });

  it("renders the given bannerHtml ahead of the page content when supplied", () => {
    const html = renderAnswerResultHtml("q", { status: "no_results" }, "<div>MY BANNER</div>");
    expect(html.indexOf("MY BANNER")).toBeLessThan(html.indexOf("Answer for"));
  });

  it("carries the ingress credential forward through the Ask form and the structure link", () => {
    const html = renderAnswerResultHtml("q", { status: "no_results" }, "", CREDENTIAL);
    expect(html).toContain('<input type="hidden" name="ingress_key" value="acme">');
    expect(html).toContain('href="/wiki/structure?ingress_key=acme"');
  });
});
