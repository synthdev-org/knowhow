// The reference display UI (plan-phase-6.md deliverable 5 / "7. The HTTP
// edge...": "A reference display app (server-rendered HTML) that is just
// one consumer of (1) [the JSON API]"). Server-rendered templates, no
// client-side framework (task brief: "this can be simple"). Depends ONLY on
// json-api.ts's plain functions + the DTOs they return — never on
// `WikiContent`/`StructureStore` directly (Key invariant 4; see json-api.ts's
// own header comment for the full reasoning).
//
// MARKDOWN RENDERING — JUDGMENT CALL (see this stage's final report): a
// minimal, hand-rolled subset renderer (headings, paragraphs, unordered
// lists, `**bold**`, `` `code` ``, and GFM footnote markers `[^key]` linked
// to a citations list), NOT a full CommonMark/GFM implementation. Sufficient
// for a v1 reference display app whose whole point (per spec-wiki.md
// "Pluggability") is to be ONE swappable consumer of the Markdown-DTO
// contract — a production-grade display adapter would drop in a real
// Markdown library without touching `WikiContent`/`PageContent.body` at all.
import type { NotValidReason } from "@knowhow/licensing";

import type { AnswerResult, Breadcrumb, Citation, PageContent, SearchResults, StructureTree, StructureTreeNode } from "../../domain/dtos.js";
import type { IngressCredentialParts } from "./edge.js";

export function htmlEscape(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function citationAnchorId(citationKey: string): string {
  return `cite-${citationKey.replace(/[^a-zA-Z0-9]+/g, "-")}`;
}

/** `[text](target)` — the one markdown link shape this renderer's callers
 * actually emit: `get-page.ts`'s `renderHubBody`/`renderFrontDoorBody` link
 * to a sibling page by bare slug (e.g. `[Apple](apple)`), never a full path
 * (bug found by iteration-3 bug-hunting, 2026-09-05: this pattern rendered as
 * literal, non-clickable `[Apple](apple)` text — `renderInline` supported
 * bold/code/footnotes only, no link syntax at all, silently breaking the
 * front-door/hub pages' entire navigation purpose per spec-wiki.md "Hub and
 * front-door pages"). A bare target (no scheme, no leading `/`) is treated as
 * an internal page slug and routed through the same `wikiLink` + credential
 * propagation every other internal link in this file uses; an already-absolute
 * `/...` path or `http(s)://...` URL is left as-is. Any OTHER scheme
 * (`javascript:`, `data:`, `vbscript:`, ...) is a HARD SECURITY CONSTRAINT,
 * same posture as `markdown-to-confluence-storage.ts`'s pinned
 * `allowDangerousProtocol: false` — `target` comes from LLM-synthesized
 * `PageContent.body`/`AnswerResult.answer` text derived from ingested,
 * untrusted connector content, so a dangerous scheme is rendered as inert
 * plain text instead of an `<a href>` a reader could click into script
 * execution. */
function renderLink(text: string, target: string, credential?: IngressCredentialParts): string {
  // A leading "//" is a scheme-relative URL to an ARBITRARY host (e.g.
  // "//evil.example/phish"), not a same-origin absolute path — `target.
  // startsWith("/")` alone would wrongly treat it as the latter and emit it
  // as a bare, same-origin-looking href a reader has every reason to trust.
  // The WHATWG URL parser (every browser, and Node's own URL) treats a
  // leading "/\" or "\/" identically to "//" when detecting the authority
  // component for special schemes (backslash is a "/" alias there), so
  // "/\evil.example/phish" resolves off-origin exactly like "//evil.example
  // /phish" despite not starting with "//" — the regex below must reject
  // that shape too, not just the literal two-slash prefix. All three
  // (leading "//", "/\", "\/") are excluded from the safe absolute-path
  // branch below so they fall through to the internal-page-slug branch
  // instead (same fail-safe posture as any other untrusted target this
  // renderer can't positively identify as safe).
  // text/target are already HTML-escaped by the caller (renderInline
  // operates on an already-`htmlEscape`d line, same as the dangerous-scheme
  // branch below) — escaping target again here double-encodes entities
  // (e.g. a query string's "&" becomes "&amp;" in the already-escaped line,
  // then "&amp;amp;" here), corrupting every external link whose URL
  // contains "&", "<", ">", '"', or "'" (any multi-parameter query string).
  if (/^https?:\/\//i.test(target) || (target.startsWith("/") && !/^[/\\]{2}/.test(target))) {
    return `<a href="${target}">${text}</a>`;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    // text/target are already HTML-escaped by the caller (renderInline
    // operates on an already-`htmlEscape`d line) — no further escaping here.
    return `[${text}](${target})`;
  }
  return `<a href="${htmlEscape(wikiLink(`/wiki/page/${encodeURIComponent(target)}`, credential))}">${text}</a>`;
}

function renderInline(escapedLine: string, credential?: IngressCredentialParts): string {
  return escapedLine
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/`(.+?)`/g, "<code>$1</code>")
    .replace(/\[\^([^\]]+)\]/g, (_match, key: string) => `<sup><a href="#${citationAnchorId(key)}">[${htmlEscape(key)}]</a></sup>`)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, linkText: string, target: string) => renderLink(linkText, target, credential));
}

/** A minimal Markdown-subset -> HTML renderer — see this file's header comment. */
export function renderMarkdownToHtml(markdown: string, credential?: IngressCredentialParts): string {
  const lines = markdown.split("\n");
  const htmlParts: string[] = [];
  let paragraphBuffer: string[] = [];
  let listBuffer: string[] = [];

  function flushParagraph(): void {
    if (paragraphBuffer.length > 0) {
      htmlParts.push(`<p>${renderInline(paragraphBuffer.join(" "), credential)}</p>`);
      paragraphBuffer = [];
    }
  }

  function flushList(): void {
    if (listBuffer.length > 0) {
      const items = listBuffer.map((item) => `<li>${renderInline(item, credential)}</li>`).join("");
      htmlParts.push(`<ul>${items}</ul>`);
      listBuffer = [];
    }
  }

  for (const rawLine of lines) {
    const line = htmlEscape(rawLine);
    // The trailing `\s+` is atomically captured via a lookahead +
    // backreference (typescript:S8786 fix — same emulated-possessive
    // technique as query-planner.ts's SYMBOL_LIKE_PATTERNS): `\s` and `.`
    // overlap, so an un-emulated `\s+(.*)$` is ambiguous about how much
    // whitespace the `\s+` should consume vs. the trailing capture,
    // risking quadratic backtracking on failure. Named groups (rather than
    // positional ones) keep the public `hashes`/`content` accessors stable
    // now that the lookahead itself needs its own capturing group.
    const headingMatch = /^(?<hashes>#{1,6})(?=(?<hspace>\s+))\k<hspace>(?<content>.*)$/.exec(line);
    const listMatch = /^[-*](?=(?<lspace>\s+))\k<lspace>(?<content>.*)$/.exec(line);

    if (line.trim().length === 0) {
      flushParagraph();
      flushList();
      continue;
    }
    if (headingMatch?.groups) {
      flushParagraph();
      flushList();
      const level = headingMatch.groups.hashes!.length;
      htmlParts.push(`<h${level}>${renderInline(headingMatch.groups.content!, credential)}</h${level}>`);
      continue;
    }
    if (listMatch?.groups) {
      flushParagraph();
      listBuffer.push(listMatch.groups.content!);
      continue;
    }
    flushList();
    paragraphBuffer.push(line.trim());
  }
  flushParagraph();
  flushList();

  return htmlParts.join("\n");
}

/** `bannerHtml`, when present, renders directly under `<body>` — before any
 * page content — so it precedes the content in both visual and DOM/reading
 * order on every page during a `warning`-state request (spec-licensing.md
 * "Performance as UX": populated from the SAME request-edge `getStatus`
 * call already on the request path, never fetched separately). */
function pageShell(title: string, bodyHtml: string, bannerHtml = ""): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${htmlEscape(title)}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 780px; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
  nav.breadcrumbs a { color: #555; text-decoration: none; }
  nav.breadcrumbs a:hover { text-decoration: underline; }
  .citations { font-size: 0.85rem; color: #444; border-top: 1px solid #ddd; padding-top: 1rem; margin-top: 2rem; }
  form.search input[type=text], form.ask input[type=text] { width: 70%; padding: 0.4rem; }
  ul.results { list-style: none; padding: 0; }
  .ask-status { border: 1px solid #ddd; background: #f7f7f7; padding: 0.75rem 1rem; border-radius: 4px; }
  ul.results li { margin-bottom: 1rem; }
  .license-banner { display: flex; gap: 0.5rem; align-items: baseline; border: 1px solid #b8860b; background: #fff8e1; color: #6b4e00; padding: 0.75rem 1rem; margin-bottom: 1.5rem; border-radius: 4px; }
  .license-banner .license-banner-label { font-weight: 700; }
  .license-refusal { border: 1px solid #a33; background: #fdecea; color: #611; padding: 1rem 1.25rem; border-radius: 4px; }
  .license-refusal .license-refusal-label { font-weight: 700; }
</style>
</head>
<body>
${bannerHtml}${bodyHtml}
</body>
</html>`;
}

const REASON_LABEL: Record<NotValidReason, string> = {
  not_installed: "no license token is installed",
  invalid_signature: "the installed license token failed verification",
  expired: "the installed license token has expired",
  revoked: "the license token has been revoked",
  subscription_lapsed: "the subscription has lapsed",
  suspended: "the account has been suspended",
  trial_expired: "the trial period has ended",
  data_integrity_error: "the license record could not be read reliably",
};

const SELF_HOSTED_REASONS = new Set<NotValidReason>(["not_installed", "invalid_signature", "expired", "revoked"]);

// `data_integrity_error` deliberately falls into neither remediation branch
// below — it can occur against either store, and the fix isn't something an
// end user can resolve either way — so it gets its own message directing to
// support rather than either the self-hosted docs or the account page.
function remediationHtml(reason: NotValidReason): string {
  if (reason === "data_integrity_error") {
    return "This looks like a data issue on our end, not something you can fix — please contact support.";
  }
  return SELF_HOSTED_REASONS.has(reason)
    ? `See the <a href="https://docs.knowhow.dev/self-hosted/licensing">self-hosted licensing docs</a> for how to install or renew a license token.`
    : `Visit your <a href="/admin/license">account &amp; license page</a> to resolve this.`;
}

/** `role="status"` — a semantic landmark so assistive tech announces it
 * without requiring a full-page re-read (spec-licensing.md "UX
 * requirements" / "Accessibility"). The text label ("License warning:")
 * ahead of the reason encodes the warning-vs-disabled distinction by more
 * than color alone, matching `renderLicenseRefusalHtml`'s own "License
 * disabled:" label below. */
export function renderLicenseBannerHtml(reason: NotValidReason, disablesAt: Date): string {
  return `<div class="license-banner" role="status">
  <span class="license-banner-label">License warning:</span>
  <span>${htmlEscape(REASON_LABEL[reason])}. Access will be disabled on ${htmlEscape(disablesAt.toISOString().slice(0, 10))} unless resolved. ${remediationHtml(reason)}</span>
</div>
`;
}

/** The static refusal page served for every `/wiki` route while `disabled`
 * (spec-wiki.md "Licensing") — no `WikiContent`/`search/app` call is made
 * to produce it. `reason` is `undefined` for the `refuse_error` gate
 * outcome (a thrown `getStatus`), whose caller deliberately does not
 * fabricate a `NotValidReason` it doesn't actually know. */
export function renderLicenseRefusalHtml(reason: NotValidReason | undefined, notValidSince?: Date): string {
  let body: string;
  if (reason === undefined) {
    body = `<div class="license-refusal">
  <p><span class="license-refusal-label">License disabled:</span> this tenant's license status could not be verified.</p>
  <p>Please try again shortly. If this persists, contact support.</p>
</div>`;
  } else {
    const notValidSinceSuffix = notValidSince ? ` since ${htmlEscape(notValidSince.toISOString().slice(0, 10))}` : "";
    body = `<div class="license-refusal">
  <p><span class="license-refusal-label">License disabled:</span> ${htmlEscape(REASON_LABEL[reason])}${notValidSinceSuffix}.</p>
  <p>${remediationHtml(reason)}</p>
</div>`;
  }
  return pageShell("License disabled", body);
}

/** `?ingress_key=...&secret=...` (or `""`) — appended to every internal
 * link/form this file renders, so a query-param-authenticated browser
 * session survives clicking through the UI instead of losing auth on the
 * first navigation (see edge.ts's `browserLinkCredentialParams` doc comment
 * for why only that credential source needs propagating). */
export function credentialQuerySuffix(credential?: IngressCredentialParts): string {
  if (credential === undefined) {
    return "";
  }
  const params = new URLSearchParams({ ingress_key: credential.ingressKey });
  if (credential.sharedSecret !== undefined) {
    params.set("secret", credential.sharedSecret);
  }
  return `?${params.toString()}`;
}

function wikiLink(path: string, credential?: IngressCredentialParts): string {
  return `${path}${credentialQuerySuffix(credential)}`;
}

/** Hidden `<input>`s carrying the credential through a `method="get"` form
 * submission — a form's `action` query string is discarded and replaced by
 * the form's own serialized fields on submit, so embedding the credential in
 * `action` (like `wikiLink` does for plain `<a href>`s) would not survive
 * submission the way it survives a click. */
function credentialHiddenInputsHtml(credential?: IngressCredentialParts): string {
  if (credential === undefined) {
    return "";
  }
  const secretInput =
    credential.sharedSecret !== undefined ? `\n  <input type="hidden" name="secret" value="${htmlEscape(credential.sharedSecret)}">` : "";
  return `\n  <input type="hidden" name="ingress_key" value="${htmlEscape(credential.ingressKey)}">${secretInput}`;
}

function renderBreadcrumbsHtml(breadcrumbs: readonly Breadcrumb[], credential?: IngressCredentialParts): string {
  if (breadcrumbs.length === 0) {
    return "";
  }
  const links = breadcrumbs.map((crumb) => {
    const href = wikiLink(`/wiki/page/${encodeURIComponent(crumb.slug)}`, credential);
    return `<a href="${href}">${htmlEscape(crumb.title)}</a>`;
  });
  return `<nav class="breadcrumbs">${links.join(" &raquo; ")}</nav>`;
}

function renderCitationsHtml(citations: readonly Citation[]): string {
  if (citations.length === 0) {
    return "";
  }
  const items = citations
    .map((citation) => {
      const refKey = `${citation.ref.type}:${citation.ref.id}`;
      return `<li id="${citationAnchorId(refKey)}">${htmlEscape(citation.ref.type)}:${htmlEscape(citation.ref.id)} — ${htmlEscape(citation.quote)}</li>`;
    })
    .join("\n");
  return `<div class="citations"><h2>Citations</h2><ol>${items}</ol></div>`;
}

function searchFormHtml(query = "", credential?: IngressCredentialParts): string {
  return `<form class="search" action="/wiki/search" method="get">
  <input type="text" name="q" value="${htmlEscape(query)}" placeholder="Search the wiki...">${credentialHiddenInputsHtml(credential)}
  <button type="submit">Search</button>
</form>`;
}

/** The "Ask" form (docs/plans/plan-complete-wiki.md Phase 3) — a separate
 * `<form>`, distinct action/route (`/wiki/ask`) from `searchFormHtml`'s own
 * `/wiki/search` above, so the two experiences never collide. */
function askFormHtml(query = "", credential?: IngressCredentialParts): string {
  return `<form class="ask" action="/wiki/ask" method="get">
  <input type="text" name="q" value="${htmlEscape(query)}" placeholder="Ask a question...">${credentialHiddenInputsHtml(credential)}
  <button type="submit">Ask</button>
</form>`;
}

export function renderPageHtml(page: PageContent, bannerHtml = "", credential?: IngressCredentialParts): string {
  const body = `
${searchFormHtml("", credential)}
${renderBreadcrumbsHtml(page.breadcrumbs, credential)}
<h1>${htmlEscape(page.title)}</h1>
<article>${renderMarkdownToHtml(page.body, credential)}</article>
${renderCitationsHtml(page.citations)}
<p><a href="${wikiLink("/wiki/structure", credential)}">Browse all pages</a></p>`;
  return pageShell(page.title, body, bannerHtml);
}

export function renderNotFoundHtml(slug: string, bannerHtml = "", credential?: IngressCredentialParts): string {
  const body = `
${searchFormHtml("", credential)}
<h1>Page not found</h1>
<p>No page exists at "${htmlEscape(slug)}".</p>
<p><a href="${wikiLink("/wiki/structure", credential)}">Browse all pages</a></p>`;
  return pageShell("Not found", body, bannerHtml);
}

function renderStructureNode(node: StructureTreeNode, credential?: IngressCredentialParts): string {
  const children = node.children.length > 0 ? `<ul>${node.children.map((child) => renderStructureNode(child, credential)).join("")}</ul>` : "";
  const href = wikiLink(`/wiki/page/${encodeURIComponent(node.slug)}`, credential);
  return `<li><a href="${href}">${htmlEscape(node.title)}</a>${children}</li>`;
}

export function renderStructureHtml(tree: StructureTree, bannerHtml = "", credential?: IngressCredentialParts): string {
  const body = `
${searchFormHtml("", credential)}
<h1>Structure</h1>
<ul>${tree.nodes.map((node) => renderStructureNode(node, credential)).join("")}</ul>`;
  return pageShell("Structure", body, bannerHtml);
}

export function renderSearchResultsHtml(query: string, results: SearchResults, bannerHtml = "", credential?: IngressCredentialParts): string {
  const items =
    results.results.length > 0
      ? results.results
          .map((result) => {
            const refKey = `${result.ref.type}:${result.ref.id}`;
            return `<li><strong>${htmlEscape(refKey)}</strong><p>${htmlEscape(result.summary ?? result.content)}</p></li>`;
          })
          .join("\n")
      : "<li>No results.</li>";
  const body = `
${searchFormHtml(query, credential)}
<h1>Search results for "${htmlEscape(query)}"</h1>
<ul class="results">${items}</ul>`;
  return pageShell("Search", body, bannerHtml);
}

/**
 * `GET /wiki/ask`'s reference display page (docs/plans/plan-complete-
 * wiki.md Phase 3). Renders the ONE of `AnswerResult`'s three states this
 * request actually got — never silently blank:
 *   - `"answered"` — the synthesized answer body (through the SAME
 *     Markdown-subset renderer `renderPageHtml` uses) plus its citation list
 *     (reusing `renderCitationsHtml` verbatim — the same styling as
 *     `PageContent.citations`).
 *   - `"abstained"` — an explicit "insufficient evidence" message.
 *   - `"no_results"` — an explicit "no results found" message.
 */
export function renderAnswerResultHtml(query: string, result: AnswerResult, bannerHtml = "", credential?: IngressCredentialParts): string {
  let resultHtml: string;
  if (result.status === "answered") {
    resultHtml = `<article>${renderMarkdownToHtml(result.answer, credential)}</article>${renderCitationsHtml(result.citations)}`;
  } else if (result.status === "abstained") {
    resultHtml = `<p class="ask-status" role="status">Insufficient evidence to answer this question.</p>`;
  } else {
    resultHtml = `<p class="ask-status" role="status">No results found.</p>`;
  }
  const body = `
${askFormHtml(query, credential)}
<h1>Answer for "${htmlEscape(query)}"</h1>
${resultHtml}
<p><a href="${wikiLink("/wiki/structure", credential)}">Browse all pages</a></p>`;
  return pageShell("Ask", body, bannerHtml);
}
