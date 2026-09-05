// Confluence storage-format HTML normalization (spec-connectors.md
// "Normalization contract": "Confluence storage-format HTML stripped of
// macros/layout noise"; plan-phase-3.md's per-source "Normalization"
// decision). This is the connector's ONLY transformation job — no chunking,
// no enrichment (those belong to indexing/ and enrichment/). Pure function,
// no I/O — unit-tested directly against recorded storage-format fixtures.
//
// Confluence's storage format is namespaced XHTML (`ac:`/`ri:` prefixes for
// macros and resource identifiers). A handful of macro/layout wrapper tags
// carry no semantic content of their own (table-of-contents, panel
// navigation, layout scaffolding, attachment/user resource identifiers) and
// are pure UI/structural noise once the content leaves Confluence's own
// renderer; everything else (paragraphs, headings, lists, tables, links) is
// left as ordinary HTML for indexing's `Chunker` to parse structurally
// (`format: 'html'`).

/** Macro names considered pure noise — dropped ENTIRELY, including their
 *  body (a table of contents or "recently updated" panel has no standalone
 *  meaning once extracted from the live page). */
const NOISE_MACRO_NAMES = new Set([
  "toc",
  "panel-navigation",
  "livesearch",
  "recently-updated",
  "children",
  "gallery",
  "jira",
  "roadmap",
]);

export function normalizeConfluenceStorageHtml(storageHtml: string): string {
  let html = storageHtml;

  html = stripNoiseAndUnwrapMacros(html);
  html = unwrapTags(html, ["ac:layout", "ac:layout-section", "ac:layout-cell"]);
  html = stripResourceIdentifiers(html);

  // Collapse whitespace runs left behind by the removals above; don't
  // otherwise reformat the remaining markup.
  return html.replace(/\n{3,}/g, "\n\n").trim();
}

/** Handles both `<ac:structured-macro ac:name="...">...</ac:structured-macro>`
 *  (with a body) and the self-closing `<ac:structured-macro ac:name="..." />`
 *  form. Noise-listed macros are dropped whole; every other macro is
 *  unwrapped down to its `ac:rich-text-body`/`ac:plain-text-body` content
 *  (macro parameters — `ac:parameter` — carry no document content and are
 *  discarded either way). */
function stripNoiseAndUnwrapMacros(html: string): string {
  // Self-closing macros carry no body and can never contain another macro,
  // so they're safe to strip in one pass regardless of nesting elsewhere.
  let out = html.replace(/<ac:structured-macro\s+ac:name="[^"]*"[^>]*\/>/g, "");

  // Paired macros can nest (e.g. an `expand` or `panel` wrapping a `code`
  // macro, or `tabs-group`/`tab`) — a real, common Confluence authoring
  // pattern. The body-exclusion `(?:(?!<ac:structured-macro)[\s\S])*?` below
  // is load-bearing: it forbids the lazy body match from crossing into
  // another macro's open tag, so a single pass only ever matches macros with
  // no remaining nested macro inside them (the innermost ones). Repeating
  // the pass until nothing changes peels nesting from the inside out, one
  // level per pass — without this, an outer macro's open tag would pair
  // with an INNER macro's closing tag instead of its own, silently dropping
  // everything between the outer open tag and that inner closing tag and
  // leaking the real closing tags as stray text.
  const innermostPairedMacro =
    /<ac:structured-macro\s+ac:name="([^"]*)"[^>]*>((?:(?!<ac:structured-macro)[\s\S])*?)<\/ac:structured-macro>/g;
  let previous: string;
  do {
    previous = out;
    out = out.replace(innermostPairedMacro, (_fullMatch: string, name: string, body: string) =>
      NOISE_MACRO_NAMES.has(name) ? "" : extractMacroBody(body),
    );
  } while (out !== previous);

  return out;
}

function extractMacroBody(macroBody: string): string {
  const richText = /<ac:rich-text-body>([\s\S]*?)<\/ac:rich-text-body>/.exec(macroBody);
  if (richText) return richText[1];

  const plainText = /<ac:plain-text-body>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/ac:plain-text-body>/.exec(macroBody);
  if (plainText) return `<pre><code>${escapeHtmlText(plainText[1])}</code></pre>`;

  // No recognized content body (e.g. only `ac:parameter` children) — the
  // macro carried no document content of its own.
  return "";
}

/**
 * CDATA content (`ac:plain-text-body`, e.g. the `code` macro) is, by
 * definition, NOT HTML-escaped in Confluence's storage format — that's the
 * whole point of CDATA. A real code sample very commonly contains `<`/`>`/`&`
 * (generics like `Map<string, number>`, comparisons like `a < b`, JSX
 * snippets, `&&`) — splicing that text verbatim into `<pre><code>...</code>
 * </pre>` (as this used to) produces output that is no longer well-formed
 * HTML, breaking this module's own contract that everything downstream of
 * normalization is "ordinary HTML for indexing's Chunker to parse
 * structurally" (this file's header comment). Left unescaped, a real HTML
 * parser reads e.g. `Array<string>` as an opening `<string>` tag rather than
 * literal text — silently swallowing "string" out of the indexed/embedded
 * content, or worse, a code sample that happens to contain
 * `<script>`/`<img onerror=...>` would round-trip as live markup wherever
 * this content is ever rendered as HTML.
 */
function escapeHtmlText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Removes a wrapper tag (open + close), keeping whatever was between them
 *  in place — used for Confluence's purely structural layout scaffolding,
 *  which has no semantic meaning of its own beyond arranging its children. */
function unwrapTags(html: string, tagNames: string[]): string {
  let out = html;
  for (const tag of tagNames) {
    out = out.replace(new RegExp(`</?${tag}(?:\\s[^>]*)?>`, "g"), "");
  }
  return out;
}

/** Resource identifiers (`<ri:page>`, `<ri:attachment>`, `<ri:user>`, ...)
 *  reference other Confluence content by id, not by visible text — they
 *  carry no content for indexing and are dropped entirely, self-closing or
 *  paired. */
function stripResourceIdentifiers(html: string): string {
  return html
    .replace(/<ri:[a-zA-Z-]+(?:\s[^>]*)?\/>/g, "")
    .replace(/<ri:[a-zA-Z-]+(?:\s[^>]*)?>[\s\S]*?<\/ri:[a-zA-Z-]+>/g, "");
}
