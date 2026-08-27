// The durable `PageContent.ref`/`PageRef{ref}` string form (domain/dtos.ts
// `PageContent.ref` doc comment: `"stable ref, e.g. wikipage:<wiki.page.id>"`).
// Centralized here so `GetPage`, `ApproveStructureChange` (which needs to
// stamp `PageWrite`/`StructureDiffEntry` results back onto real refs a
// caller can look up again), and every test's fake `StructureStore` agree on
// exactly one convention rather than each re-deriving the "wikipage:" prefix.
import type { PageRecord, PageRef } from "../domain/dtos.js";

const WIKIPAGE_REF_PREFIX = "wikipage:";

export function toPageRefString(pageId: string): string {
  return `${WIKIPAGE_REF_PREFIX}${pageId}`;
}

/** Inverse of {@link toPageRefString} — extracts the raw `wiki.page.id` UUID
 *  from a `PageContent.ref` string (docs/plans/plan-complete-wiki.md Phase 5:
 *  `ConfluenceExportPageMapStore`'s key is the raw `wikiPageId`, not the
 *  prefixed ref string `WikiContent.getPage` returns). Throws if `ref`
 *  doesn't carry the expected prefix — every `PageContent.ref` `GetPage`
 *  ever returns is always produced by {@link toPageRefString} in the first
 *  place, so a mismatch here means a caller passed something that was never
 *  a real page ref. */
export function wikiPageIdFromRef(ref: string): string {
  if (!ref.startsWith(WIKIPAGE_REF_PREFIX)) {
    throw new Error(`page-ref: "${ref}" is not a wikipage ref (expected prefix "${WIKIPAGE_REF_PREFIX}")`);
  }
  return ref.slice(WIKIPAGE_REF_PREFIX.length);
}

/** True iff `ref` (the two-form `PageRef` selector — see domain/dtos.ts's
 * doc comment) identifies `page`. */
export function pageMatchesRef(page: Pick<PageRecord, "id" | "slug">, ref: PageRef): boolean {
  return "slug" in ref ? page.slug === ref.slug : ref.ref === toPageRefString(page.id);
}

/** A short, stable label for a `PageRef` — used only in error messages
 * (`PageNotFoundError`), never returned from a port. */
export function describePageRef(ref: PageRef): string {
  return "slug" in ref ? `slug:${ref.slug}` : ref.ref;
}
