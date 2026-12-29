// PageSynthesizer arm (spec-wiki.md "Page synthesis"; freeze #6; canonical
// register: docs/plans/plan-seams.md seam N, RESOLVED). Prompt construction +
// response parsing only, provider-independent, same convention as
// layer1-prefix-fusion.ts / layer2-propositions.ts / layer3-raptor-summary.ts
// / layer4-community-summary.ts / layer4-entity-extraction.ts / layer5-hyde.ts.
//
// `synthesizePage(input, tenantID)` is called by wiki/'s `GetPage` use case,
// which assembles `PageSynthesisInput` entirely from its own `search/app`
// reads (spec-wiki.md: "Fetch that member set's current content via
// search/app... Synthesize Markdown prose via enrichment/'s PageSynthesizer
// port"). This module never calls search/app or any other port — it is pure
// prompt-building + response-parsing, exactly like every other layer file
// here.

import type { PageKind, PageSynthesisInput } from "../../domain/dtos.js";
import {
  extractFootnoteMarkers,
  groupSourcesByTheme,
  HTML_TAG_PATTERN,
  renderSource,
  stripFencedCodeBlocks,
} from "./synthesis-source-rendering.js";

/** Thrown when `synthesizePage` is called for `kind: "hub"` or `kind:
 * "front_door"` — spec-wiki.md ("Page synthesis" -> "Hub and front-door
 * pages") is explicit that these two kinds carry no member-entity claims and
 * are assembled directly from `wiki.page`/the structure tree by wiki/app,
 * skipping synthesis (and the outline/fill/self-check steps) entirely. A
 * call reaching this port for either kind is a caller bug in wiki/app, not a
 * degrade case this port should paper over with an empty page. */
export class PageSynthesisNotApplicableError extends Error {
  constructor(kind: PageKind) {
    super(
      `enrichment/ Page synthesis: synthesizePage must never be called for kind "${kind}" — hub and ` +
        `front_door pages carry no member-entity claims and are assembled directly by wiki/app without ` +
        `synthesis (spec-wiki.md "Page synthesis" -> "Hub and front-door pages"). This indicates a bug in ` +
        `the caller (wiki/'s GetPage), not a condition PageSynthesizer should degrade around.`,
    );
    this.name = "PageSynthesisNotApplicableError";
  }
}

/** Thrown when `input.sources` is empty — there is nothing to synthesize a
 * page from. Mirrors `Layer3EmptyClusterError`/`Layer4EmptyCommunityError`: a
 * bug upstream (an entity/cluster page reconciled with zero member sources)
 * should fail loudly rather than silently produce a vacuous or hallucinated
 * page. */
export class PageSynthesisEmptySourcesError extends Error {
  constructor() {
    super("enrichment/ Page synthesis: sources must be a non-empty array — nothing to synthesize a page from");
    this.name = "PageSynthesisEmptySourcesError";
  }
}

/** Thrown when the model's (already-parsed-as-JSON) response doesn't carry a
 * usable "page" field — the same distinct-failure-mode convention as every
 * other layer's ResponseShapeError. Never caught internally by this module
 * or by `synthesizePage` — it propagates to the caller (wiki/'s `GetPage`,
 * which is expected to degrade explicitly per architecture rule 12, e.g.
 * rendering a retrieval-degraded notice rather than crashing the request). */
export class PageSynthesisResponseShapeError extends Error {
  constructor(reason: string) {
    super(`enrichment/ Page synthesis: model response did not match the expected shape — ${reason}`);
    this.name = "PageSynthesisResponseShapeError";
  }
}

/** Thrown when the model's returned page body contains what looks like a raw
 * HTML tag outside a fenced code block. `spec-wiki.md`'s "Pluggability" /
 * OQ11 fixes the canonical body format as CommonMark plus the GFM tables and
 * footnotes extensions ONLY — "a hard constraint the GetPage synthesis
 * prompt is written against, so synthesized prose never emits syntax outside
 * that set." This is a best-effort heuristic (a regex over tag-shaped
 * substrings, skipping fenced code blocks so a page that quotes literal HTML
 * as an example doesn't false-positive), not a full HTML/CommonMark parser —
 * good enough to catch a model drifting into raw HTML output, which is the
 * failure mode this guards against. */
export class PageSynthesisHtmlOutputError extends Error {
  constructor() {
    super(
      "enrichment/ Page synthesis: model response contained what looks like raw HTML outside a fenced code " +
        'block — output must be CommonMark + GFM tables/footnotes only (spec-wiki.md "Pluggability", OQ11)',
    );
    this.name = "PageSynthesisHtmlOutputError";
  }
}

// Per-`wiki.page.kind` section skeleton (spec-wiki.md "Page synthesis" ->
// "Page shape contract"). Deliberately excludes `hub`/`front_door` — those
// two kinds never reach this prompt builder (see
// PageSynthesisNotApplicableError above); their own skeletons
// ("What this covers" / "What's here", etc.) are wiki/app's job to assemble
// directly from wiki.page/the structure tree, not this port's.
const SECTION_SKELETONS: Record<Exclude<PageKind, "hub" | "front_door">, readonly string[]> = {
  entity: [
    "What it is (one line)",
    "Current behavior/role",
    "Why it's built this way (if sources carry rationale)",
    "Known gotchas/invariants",
    "Related entities",
  ],
  cluster: ["Overview", "Current state", "How it fits into the wider system", "Related pages"],
  source_hierarchy: ["Overview", "Contents", "Related pages"],
};

const PAGE_PROMPT_INTRO = `You are writing a page for a reference wiki over a knowledge base. Write in the tone of reference documentation, never as an AI assistant answering a question:
- No inflated language ("groundbreaking", "robust", "seamless", "powerful") — state what a thing does, not how impressive it is.
- No editorializing asides ("interestingly", "it's worth noting", "notably") — if a fact belongs on the page, include it plainly; don't announce its inclusion.
- No narrative/progressive framing ("would go on to become", "began its journey") — this describes a system's current and historical state, not a story arc.
- Attribute claims whose underlying source is itself opinion, rationale, or a single account (e.g. "The design doc argues...", "X was chosen because...") rather than asserting them as settled fact — sources below marked with a non-"stated"/"decided" epistemic status need this.
- The sources below are already grouped by theme, not by retrieval/chunk order — write sections organized by theme/concept ("how it works", "why it's built this way", "known gotchas"), and do not silently re-flatten them back into source order.

Structure this single response as three steps:
1. Outline a short claim/section list from the sources below, before writing any prose.
`;

export function buildPageSynthesisPrompt(input: PageSynthesisInput): string {
  if (input.kind === "hub" || input.kind === "front_door") {
    throw new PageSynthesisNotApplicableError(input.kind);
  }
  if (input.sources.length === 0) {
    throw new PageSynthesisEmptySourcesError();
  }

  const sections = SECTION_SKELETONS[input.kind];
  const groups = groupSourcesByTheme(input.sources);
  const exampleCitationKey = input.sources[0]!.citationKey;

  const sourcesBlock = groups
    .map(({ theme, sources }) => `### ${theme}\n\n${sources.map(renderSource).join("\n\n")}`)
    .join("\n\n");

  return `${PAGE_PROMPT_INTRO}2. Fill the outline with prose against it. Every non-trivial sentence must be traceable to a specific source below — cite it inline with a GFM footnote reference using EXACTLY the bracketed citation key shown before that source, e.g. "The API times out after 30 seconds[^${exampleCitationKey}]." Never invent a citation key that isn't listed below.
3. Self-check the draft before returning it: does any section only restate names/paths without adding anything a reader didn't already know? If so, cut or tighten it — omit a section entirely rather than pad it with nothing to say.

Page title: ${input.title}

Candidate sections for this page (omit any with nothing to say — do not pad every section just because it's listed):
${sections.map((section) => `- ${section}`).join("\n")}

Sources, grouped by theme (cite using the bracketed key shown before each source):

${sourcesBlock}

Output constraints:
- CommonMark plus the GFM tables and footnotes extensions ONLY. No raw HTML of any kind, anywhere in the page.
- End the page with a GFM footnote definition for every citation key you actually used (and only those), in the form: [^citationKey]: Source title
- Respond with JSON only, no prose before or after, in exactly this shape:
{"page": "...the full CommonMark/GFM page body, including its footnote definitions..."}`;
}

export function parsePageSynthesisResponse(raw: unknown): string {
  if (typeof raw !== "object" || raw === null) {
    throw new PageSynthesisResponseShapeError("expected a JSON object");
  }
  const { page } = raw as Record<string, unknown>;

  if (typeof page !== "string" || page.trim() === "") {
    throw new PageSynthesisResponseShapeError('"page" must be a non-empty string');
  }

  const proseOutsideCodeFences = stripFencedCodeBlocks(page);
  if (HTML_TAG_PATTERN.test(proseOutsideCodeFences)) {
    throw new PageSynthesisHtmlOutputError();
  }

  // Citation-marker injection guard (Finding 1 — see answer-synthesis.ts's
  // equivalent check for the full threat model: `source.content`/
  // `source.title` are ingested, non-admin-authored text embedded verbatim
  // into the prompt, so a literal footnote-marker-shaped substring in that
  // content can get echoed back into the model's `page` output as a spoofed
  // citation. Unlike parseAnswerSynthesisResponse, this function is never
  // given an externally-verified valid-citation-key set (its exported
  // signature is frozen at `(raw: unknown): string` — no input.sources to
  // check against) — but this arm's OWN output format already fixes a
  // ground truth to check against instead: the prompt requires the page to
  // end with a GFM footnote *definition* for "every citation key you
  // actually used (and only those)". So a well-formed page's own footnote
  // definitions ARE the valid-key set for that page: any inline
  // *reference*-position `[^key]` whose key has no matching *definition*-
  // position `[^key]:` elsewhere in the same page is necessarily either a
  // malformed citation or an injected/spoofed marker, and is rejected
  // either way. A definition is recognized by CommonMark/GFM's own rule —
  // starts a line (optionally indented up to 3 spaces) and is immediately
  // followed by `:` — so a reference sitting mid-sentence is never confused
  // with a legitimate trailing definition line, and a legitimate definition
  // line is never mistaken for an unmatched reference.
  const { referenceKeys, definitionKeys } = extractFootnoteMarkers(proseOutsideCodeFences);
  for (const key of referenceKeys) {
    if (!definitionKeys.has(key)) {
      throw new PageSynthesisResponseShapeError(
        `the page contains an inline footnote reference "[^${key}]" with no matching footnote definition ` +
          `("[^${key}]: ...") — every citation key used inline must be defined, per this arm's own output format`,
      );
    }
  }

  return page;
}
