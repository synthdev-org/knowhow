// Pure CLI rendering-format helpers (docs/plans/plan-deliver-axi-cli.md
// Phase 2; docs/specs/spec-knowhow-axi.md R3.3/R5.1/R9.1). Given an
// already-narrowed (`field-narrowing.ts`) / already-truncated
// (`@knowhow/content-preview`) result, produces the pieces of the final
// plain-text/TOON-ready output: the truncation-indicator string, the
// definitive "0 results" state, and the assembled next-step suggestion
// lines (`suggested-next.ts`).
//
// PURE formatting only — this file must NOT import
// `../adapters/toon-encoding.ts` or call `encodeToon` itself. Composing this
// module's output with an actual TOON encode is an `app/`-layer concern
// (architecture rule 2: domain must not depend on adapters) — a prior draft
// of this plan put that call here and `plan-review` flagged it as a
// layering violation; `domain/no-adapter-imports.test.ts` is the mechanism
// that now proves this file stays clean.
//
// It MAY import `@knowhow/content-preview` — that package is a plain
// domain-level leaf with no adapter/vendor-SDK dependency of its own (unlike
// `@toon-format/toon`, which `adapters/toon-encoding.ts` exists specifically
// to isolate), so importing its `ContentPreview` type here to describe this
// file's own parameter shape does not reach across the adapters/ boundary.
import type { ContentPreview } from "@knowhow/content-preview";

/** R5.1 — the definitive, unambiguous zero-results state. */
export const ZERO_RESULTS_TEXT = "0 results";

/**
 * Renders the result-count line shown above a `search`/`related` result
 * list: the fixed R5.1 zero-results state for `count === 0`, a pluralized
 * count otherwise.
 */
export function formatResultCount(count: number): string {
  if (count === 0) {
    return ZERO_RESULTS_TEXT;
  }
  return `${String(count)} result${count === 1 ? "" : "s"}`;
}

/**
 * R3.3 — the default TOON/terminal-view truncation indicator, e.g.
 * `"...(500/2400 chars)"`: the shown preview's length over the untruncated
 * source's full length, both counted in Unicode code points (matching
 * `@knowhow/content-preview`'s own counting convention, so the two numbers
 * are directly comparable). Returns `undefined` when `preview.truncated` is
 * `false` — no indicator is shown for untruncated content. Reads
 * `preview.previewLength` directly rather than re-walking `preview.content`
 * with a second code-point count — `truncateContent` already knows this
 * value by construction (code-review finding).
 */
export function formatTruncationIndicator(preview: ContentPreview): string | undefined {
  if (!preview.truncated) {
    return undefined;
  }
  return `...(${String(preview.previewLength)}/${String(preview.fullLength)} chars)`;
}

/**
 * Flattens each result's individual suggested-next lines (`suggested-next.ts`'s
 * `suggestedNextLines`, one call per result) into the single ordered list of
 * lines printed at the end of a result set. A result with no lines
 * contributes nothing; a result with `undefined` (R9.2's fetch-detail case)
 * is simply never included in `perResultLines` by the caller.
 */
export function assembleSuggestionLines(perResultLines: string[][]): string[] {
  return perResultLines.flat();
}
