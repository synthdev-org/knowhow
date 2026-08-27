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
  // The negative lookbehind `(?<!\/)>` on the open-tag terminator is
  // load-bearing: without it, a SELF-CLOSING macro earlier in the document
  // (`<ac:structured-macro .../>`) would still satisfy "some chars then a
  // bare >", and the lazy body-match `[\s\S]*?` would then greedily search
  // forward past unrelated content for the NEXT paired macro's closing tag
  // — silently swallowing everything in between. Excluding a "/>"-terminated
  // open tag keeps this pattern matching only genuinely paired macros.
  let out = html.replace(
    /<ac:structured-macro\s+ac:name="([^"]*)"[^>]*(?<!\/)>([\s\S]*?)<\/ac:structured-macro>/g,
    (fullMatch: string, name: string, body: string) => (NOISE_MACRO_NAMES.has(name) ? "" : extractMacroBody(body)),
  );
  out = out.replace(/<ac:structured-macro\s+ac:name="[^"]*"[^>]*\/>/g, "");
  return out;
}

function extractMacroBody(macroBody: string): string {
  const richText = /<ac:rich-text-body>([\s\S]*?)<\/ac:rich-text-body>/.exec(macroBody);
  if (richText) return richText[1];

  const plainText = /<ac:plain-text-body>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/ac:plain-text-body>/.exec(macroBody);
  if (plainText) return `<pre><code>${plainText[1]}</code></pre>`;

  // No recognized content body (e.g. only `ac:parameter` children) — the
  // macro carried no document content of its own.
  return "";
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
