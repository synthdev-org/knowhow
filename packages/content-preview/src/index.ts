// Content-truncation metadata (docs/plans/plan-axi-mcp-adaptation.md Phase 1;
// spec-axi.md R3.1/R3.2/R3.4, AXI principle 3) — a pure domain helper that
// computes the truncated wire preview a `knowhow_search`/`knowhow_related`
// result's `content` field renders as, plus the `content_truncated`/
// `content_full_length` metadata pair that must always accompany it
// (R3.1: "always present regardless of whether truncation occurred"). Pure,
// no I/O — this module's own "domain/ holds pure rendering helpers, app/
// wires them into the wire shape" split (fact-context.ts/refs.ts already
// follow it; search-tool.ts is the sole caller here).
//
// `content_full_length` being "character count of the untruncated source"
// (R3.1) only carries information because the wire `content` field itself
// becomes the truncated preview below `maxChars`+1 — otherwise the field
// would be trivially redundant with `content.length`. This is the concrete
// fix for the PRD's Problem #2 ("content is returned at full length with no
// signal that it's a preview... forcing an agent to guess"): search results
// are a bounded preview, `knowhow_fetch` (R3.3) is the documented path to
// the full content.
//
// Reuse considered and rejected (plan-axi-mcp-adaptation.md "Reuse found"):
// two existing `truncate(text, maxLength)` helpers already exist
// (`packages/search/src/app/synthesize-answer.ts:58`,
// `packages/wiki/src/app/citations.ts:10` — the latter's own header notes it
// was extracted specifically to stop a second drift). Both slice via raw
// `text.slice(0, maxLength - 1)` — UTF-16 CODE UNIT indexing, which CAN
// split a surrogate pair (e.g. an astral-plane emoji, U+10000 and above) in
// half, producing an unpaired low/high surrogate in the output string. R3.4
// requires truncation "never split inside... a surrogate pair" — a real,
// not cosmetic, semantic difference from both siblings, so a third function
// is justified here rather than a third copy of the same bug (both existing
// helpers also return a bare string, not this richer
// `{ content, truncated, fullLength }` shape).

/**
 * R3.2's proposed default character threshold, below which content is never
 * truncated (docs/specs/spec-axi.md, Assumptions — "Truncation preview
 * length"). A named exported constant with an optional-override parameter on
 * `truncateContent` below, mirroring `computeOverfetchLimit`'s own
 * `(limit, factor = SEARCH_OVERFETCH_FACTOR, ...)` shape
 * (`packages/search/src/app/overfetch.ts`) exactly — not a magic number
 * inline, and deliberately NOT a new env var (the plan's own "Assumptions"
 * section: R3.2's Open Item only asked for "likely worth making a
 * configurable value," not an env-var-tunable-at-deploy-time one).
 */
export const DEFAULT_CONTENT_PREVIEW_CHARS = 500;

export interface ContentPreview {
  /** The (possibly-truncated) preview text — the wire `content` field's actual value. */
  content: string;
  /** Always present, never omitted (R3.1) — true iff `content` above is shorter than the untruncated source. */
  truncated: boolean;
  /** Always present, never omitted (R3.1) — the untruncated source's length, in Unicode code points (see below), never affected by truncation. */
  fullLength: number;
  /**
   * `content`'s own length in Unicode code points — equal to `fullLength`
   * when untruncated, or `maxChars` when truncated. Callers that need the
   * shown preview's length (e.g. `knowhow-axi`'s truncation-indicator
   * rendering) can read this instead of re-walking `content` a second time
   * with their own code-point count (code-review finding).
   */
  previewLength: number;
}

/**
 * Truncates `content` to at most `maxChars` UNICODE CODE POINTS — walked via
 * `for...of` (the JS string iteration protocol, which yields code points,
 * not UTF-16 code units) rather than raw `content.slice(...)` indexing, so
 * R3.4's "never split a surrogate pair" holds BY CONSTRUCTION, never as a
 * bolted-on special case. `fullLength` counts the same way
 * (docs/plans/plan-axi-mcp-adaptation.md's own "Assumptions" — implementer
 * discretion between UTF-16 code units and code points, "as long as it's
 * consistent with whatever slicing `truncateContent` uses" — code-point
 * counting is both correct for the slice below and the simplest choice here).
 *
 * Single pass, no array allocation (code-review finding — the original
 * `[...content]` spread materialized an array of every code point up front
 * even when `content` was nowhere near `maxChars`, the overwhelmingly common
 * case for every `knowhow_search`/`knowhow_related` result). `ch.length` is 1
 * for a BMP code point and 2 for a surrogate pair, so accumulating it gives
 * the exact UTF-16 offset to `content.slice(0, ...)` at — always landing on a
 * code-point boundary, never splitting a pair.
 *
 * `maxChars` defaults to `DEFAULT_CONTENT_PREVIEW_CHARS` (the same
 * required-value/optional-override shape `computeOverfetchLimit` uses for
 * `factor`) so every real call site in this module can simply write
 * `truncateContent(item.content)` without repeating the constant.
 */
export function truncateContent(content: string, maxChars: number = DEFAULT_CONTENT_PREVIEW_CHARS): ContentPreview {
  let count = 0;
  let utf16Offset = 0;
  let sliceEndOffset: number | undefined;
  for (const ch of content) {
    if (count === maxChars) {
      sliceEndOffset = utf16Offset;
    }
    count++;
    utf16Offset += ch.length;
  }
  if (sliceEndOffset === undefined) {
    // Below (or exactly at) the threshold — R3.2: "below which content is
    // never truncated." `content` is returned verbatim, unmodified.
    return { content, truncated: false, fullLength: count, previewLength: count };
  }
  // The slice was cut the moment `count === maxChars` above, so the
  // returned `content` has exactly `maxChars` code points — no need to
  // re-walk it to learn what's already known here.
  return { content: content.slice(0, sliceEndOffset), truncated: true, fullLength: count, previewLength: maxChars };
}
