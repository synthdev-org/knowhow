// Pure Markdown (CommonMark + GFM tables/footnotes — spec-wiki.md OQ11's
// committed `PageContent.body` flavor) -> Confluence storage-format (XHTML)
// converter (docs/plans/plan-complete-wiki.md Phase 5). No I/O
// (architecture rule 2 — domain never depends on infrastructure);
// `adapters/export/confluence/confluence-write-client.ts` is the one place
// that ever calls `createPage`/`updatePage` with this function's output.
//
// SECURITY — fixes two `plan-review` findings at once (docs/plans/
// plan-complete-wiki.md Phase 5 / "Security review"):
//   - *Code reuse:* the first draft proposed hand-rolling a second Markdown
//     parser via regex, which docs/adr/0003's own correction note says a
//     production consumer shouldn't do. This uses `micromark` (a real,
//     battle-tested CommonMark+GFM implementation) instead.
//   - *Injection:* `PageContent.body` traces back to INGESTED connector
//     content, not only admin-authored text — a table cell or footnote
//     containing well-formed Confluence storage-format markup (e.g. a
//     structured macro tag) must never ride through unescaped and execute
//     as live markup for every viewer of the exported page. `micromark`'s
//     default HTML compiler HTML-escapes all text content by construction.
//
// That escaping guarantee is CONDITIONAL, not automatic (a `plan-review`
// finding, pass 2): it holds only while `allowDangerousHtml`/
// `allowDangerousProtocol` stay at their default `false`. Both are pinned
// explicitly below — not merely left at their (currently-`false`) default —
// so a later, unrelated change to the compiler options elsewhere can never
// silently flip them. THIS IS A HARD SECURITY CONSTRAINT, NEVER A
// FORMATTING PREFERENCE. Do not change either value without a security
// review; `markdown-to-confluence-storage.test.ts` asserts both are
// actually constructed this way, plus a dedicated hostile-input case
// proving a table cell/footnote containing literal Confluence
// storage-format-shaped markup comes out escaped, never live.
import { micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";

/** Exported so the test file can assert the compiler is actually
 *  constructed with both dangerous-content options pinned `false` — see
 *  this file's header comment. */
export const MICROMARK_HTML_OPTIONS = {
  extensions: [gfm()],
  htmlExtensions: [gfmHtml()],
  // HARD SECURITY CONSTRAINT — see this file's header comment. Never `true`.
  allowDangerousHtml: false,
  // HARD SECURITY CONSTRAINT — see this file's header comment. Never `true`.
  allowDangerousProtocol: false,
};

/** Mirrors `adapters/http/display.ts`'s own `citationAnchorId` convention
 *  (same superscript-anchor mapping, applied to XHTML output instead of
 *  browser HTML) — kept as an independent implementation, not a shared
 *  import: `display.ts` lives in `adapters/http`, and this file is domain/,
 *  pure, no-I/O code that must never depend on an adapters-layer file
 *  (architecture rule 2). */
function citationAnchorId(footnoteKey: string): string {
  return `cite-fn-${footnoteKey.replace(/[^a-zA-Z0-9]+/g, "-")}`;
}

/**
 * `micromark-extension-gfm`'s own footnote HTML shape is a GitHub-specific
 * `<section data-footnotes>` wrapper with `aria-*`/`data-*`/`class="sr-
 * only"` attributes and "back to reference" arrow links — not the plain
 * anchor-linked reference list `display.ts`'s citations already establish,
 * and not obviously Confluence-storage-format-safe markup either. This pass
 * rewrites it into that same plain shape (docs/plans/plan-complete-wiki.md
 * Phase 5: "a small, pure post-processing pass maps the one construct
 * Confluence storage format has no native equivalent for — GFM footnotes —
 * into an anchor-linked reference list at the page's end").
 *
 * SAFE BY CONSTRUCTION, not a new injection surface: every pattern matched
 * below is a FIXED, literal structural marker `micromark-extension-gfm`'s
 * footnote HTML extension itself always emits (`data-footnote-ref`,
 * `aria-describedby="footnote-label"`, `data-footnote-backref`, the
 * `<section data-footnotes>` wrapper) — never a pattern user-controlled
 * `PageContent.body` text could itself produce, since any literal
 * occurrence of this same HTML text in SOURCE Markdown is escaped by the
 * compiler above (`&lt;a href=...`), not emitted as a raw `<a>` tag. This
 * pass only ever rewrites markup `micromark` itself generated; it never
 * re-interprets, un-escapes, or re-parses user content.
 */
function remapFootnotes(html: string): string {
  // Inline reference: <sup><a href="#user-content-fn-KEY" id="user-content-fnref-KEY" data-footnote-ref="" aria-describedby="footnote-label">N</a></sup>
  // -> <sup><a href="#cite-fn-KEY">[N]</a></sup> (the <sup> itself is left
  // untouched by this replace — only the inner <a> changes).
  let out = html.replace(
    /<a href="#user-content-fn-([^"]+)" id="user-content-fnref-[^"]+" data-footnote-ref="" aria-describedby="footnote-label">([^<]*)<\/a>/g,
    (_match, key: string, label: string) => `<a href="#${citationAnchorId(key)}">[${label}]</a>`,
  );

  // "Back to reference" backlink(s) inside the definition list — dropped
  // entirely, never carried over: this converter's reference list has no
  // "jump back to the inline marker" affordance, matching display.ts's own
  // citations list convention (a plain numbered/anchored list, no
  // backlinks). A footnote referenced more than once emits more than one
  // of these per <li>, hence the global flag.
  // Leading `\s*` is atomically captured via a lookahead + backreference
  // (typescript:S8786 fix — same emulated-possessive technique as
  // query-planner.ts's SYMBOL_LIKE_PATTERNS/display.ts's heading-line
  // regexes): unbounded-quantifier-then-literal, used unanchored inside a
  // global replace over arbitrarily large ingested HTML, is exactly the
  // shape the rule flags as quadratic on a non-match.
  out = out.replace(
    /(?=(\s*))\1<a href="#user-content-fnref-[^"]+" data-footnote-backref="" aria-label="[^"]*" class="data-footnote-backref">[\s\S]*?<\/a>/g,
    "",
  );

  // Definition anchor ids: id="user-content-fn-KEY" -> id="cite-fn-KEY".
  // Must run AFTER the inline-reference replace above (which already
  // consumed every "user-content-fnref-..." occurrence) — though in
  // practice the two never collide anyway, since "fn-" never matches
  // inside "fnref-" (no literal "fn-" substring there).
  out = out.replace(/id="user-content-fn-([^"]+)"/g, (_match, key: string) => `id="${citationAnchorId(key)}"`);

  // The wrapper itself: GitHub's <section data-footnotes><h2 class="sr-
  // only">Footnotes</h2>... shape becomes a plain <div>.
  out = out.replace(
    /<section data-footnotes="" class="footnotes"><h2 id="footnote-label" class="sr-only">Footnotes<\/h2>\n([\s\S]*)<\/section>\n?/,
    (_match, list: string) => `<div class="footnotes">${list}</div>\n`,
  );

  return out;
}

/** Matches a plain `<a href="...">...</a>` anchor with no other attributes —
 *  exactly what `micromark`'s compiler emits for a Markdown link, and
 *  distinct in shape from the footnote anchors `remapFootnotes` above
 *  already consumed (those always carry extra `id`/`data-footnote-ref`/
 *  `aria-describedby` attributes, so they never match this pattern; this
 *  must run AFTER `remapFootnotes`, not before, so its inline-reference
 *  rewrite — `<a href="#cite-fn-KEY">[N]</a>` — has already happened and
 *  would otherwise coincidentally match here too, were it not already
 *  excluded by the leading-`#` check in `isInternalPageLinkHref` below). */
const PLAIN_ANCHOR_PATTERN = /<a href="([^"]*)">([^<]*)<\/a>/g;

/** `get-page.ts`'s `renderHubBody`/`renderFrontDoorBody` are the only
 *  callers that ever emit a Markdown link into `PageContent.body`
 *  (`display.ts`'s own header comment documents this as "the one Markdown
 *  link shape this renderer's callers actually emit"), always shaped
 *  `[${page.title}](${page.slug})` — a bare relative target, no scheme, no
 *  leading `/`. Anything else reaching this function is either an absolute
 *  external URL, a same-page footnote/citation fragment (`#...`), another
 *  scheme, or `micromark`'s own dangerous-protocol neutralization (`href=""`
 *  — see `allowDangerousProtocol: false` above) — none of those are an
 *  internal wiki-page reference, and must be left as an ordinary anchor. */
function isInternalPageLinkHref(href: string): boolean {
  if (href === "" || href.startsWith("#")) return false;
  if (/^https?:\/\//i.test(href)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return false;
  return true;
}

/**
 * Rewrites an internal wiki-page link (a bare-slug anchor from
 * `renderHubBody`/`renderFrontDoorBody` — see `isInternalPageLinkHref`'s own
 * doc comment) into Confluence's storage-format page-link macro
 * (`<ac:link><ri:page ri:content-title="..."/></ac:link>`), which Confluence
 * resolves BY TITLE at render time, rather than leaving it as a plain
 * `<a href="slug">` — a relative href that resolves against the CONFLUENCE
 * page's own URL, not the wiki's, and 404s on every click (bug found by
 * wiki bug-hunting, 2026-09-05: every hub/front-door page's entire
 * navigation-list content is exactly this link shape, so every such link in
 * every exported hub/front-door page was silently dead in the Confluence
 * UI).
 *
 * Resolving BY TITLE (rather than looking up the target's Confluence page id
 * via `ConfluenceExportPageMapStore`) deliberately avoids a forward-reference
 * problem this file has no way to solve anyway: `run-confluence-export.ts`
 * walks the tree depth-first, so a hub/front-door page's links to its own
 * children are always written BEFORE those children have been exported and
 * mapped. Confluence's page-link macro tolerates this natively — it renders
 * a normal "unresolved"/broken-link placeholder for a title that doesn't
 * exist yet, then automatically starts resolving once a same-titled page is
 * created, with no re-export of the linking page required. This relies on
 * `run-confluence-export.ts` always calling `createPage`/`updatePage` with
 * the wiki page's own `page.title` verbatim as the Confluence title (true
 * today — see that file's `exportOneNode`), which is exactly the same string
 * `renderHubBody`/`renderFrontDoorBody` already used as the link's text.
 * `ri:space-key` is deliberately omitted: it defaults to the current space,
 * which is always correct here since every page this function's caller ever
 * exports for one tenant's run goes into that tenant's single configured
 * space.
 */
function remapInternalPageLinks(html: string): string {
  return html.replace(PLAIN_ANCHOR_PATTERN, (match, href: string, text: string) => {
    if (!isInternalPageLinkHref(href)) return match;
    return `<ac:link><ri:page ri:content-title="${text}" /></ac:link>`;
  });
}

/**
 * Converts `PageContent.body` (CommonMark + GFM tables/footnotes) into a
 * Confluence storage-format XHTML fragment suitable for
 * `ConfluenceWriteClient.createPage`/`updatePage`'s `storageHtml`
 * parameter. Headings/paragraphs/lists/tables/bold/code pass through
 * unchanged from `micromark`'s own compiler output — Confluence storage
 * format is XHTML-compatible (docs/plans/plan-complete-wiki.md Phase 5).
 * Pure — no I/O, no network, safe to call from any layer.
 */
export function markdownToConfluenceStorage(markdown: string): string {
  const html = micromark(markdown, MICROMARK_HTML_OPTIONS);
  return remapInternalPageLinks(remapFootnotes(html));
}
