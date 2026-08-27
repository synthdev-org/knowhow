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
  return remapFootnotes(html);
}
