// Row-level status classification for the Confluence Pages report
// (docs/specs/spec-manage-confluence-index.md R7/R8;
// docs/plans/plan-manage-confluence-index.md WP4, Assumption A5). Pure
// derivation over fields already present on an already-fetched row — no
// I/O, no server round trip — mirroring
// packages/admin/src/screens/connectors/connector-health-rules.ts's
// single-responsibility pattern exactly (architecture rule 6: skip port/
// adapter ceremony for a plain function with no plausible second backing
// technology).
//
// Distinct from R10's "needs attention only" FILTER, which is entirely
// server-side (connectors/runtime's `ListDocumentStatus`
// `filter.needsAttentionOnly`, docs/plans/plan-manage-confluence-index.md
// WP2/WP3) — this module never decides which rows are ON the current page,
// only which Badge/label a row already on the page gets.

export type ConfluencePageStatus = "never_indexed" | "failed" | "ok";

/** Only the two fields this derivation needs — accepts the real
 *  `ConfluencePageReportRowDto` (or any fixture carrying at least these
 *  two), same "narrow input" style `connector-health-rules.ts`'s own
 *  predicates use. */
export interface ConfluencePageStatusInput {
  readonly lastAttemptedAt: string;
  readonly lastSuccessAt: string | null;
}

/**
 * "Never indexed" covers a row that has never once succeeded
 * (`lastSuccessAt === null`) — this is the ONLY state a page whose most
 * recent (and every prior) attempt failed can be in the very first time it
 * is ever attempted, and stays true for a page that has been attempted
 * repeatedly but never once succeeded (Assumption A5's own test note: both
 * "no row at all" — which never reaches this function, since such a page
 * never appears in the report to begin with — and "a row with
 * `lastSuccessAt: null`" render identically as "Never indexed").
 *
 * "Failed" is a row that HAS succeeded at least once, but whose most recent
 * attempt was a failure — `lastSuccessAt < lastAttemptedAt` (ISO-8601
 * timestamp strings compare correctly with plain `<`: same fixed format,
 * so lexicographic order equals chronological order). This mirrors
 * `ListDocumentStatus`'s own `needsAttentionOnly` predicate
 * (`connectors/runtime/domain/document-status.ts`) deliberately, for the
 * same reason that predicate isn't a `lastError !== null` check: a
 * cleared-then-re-failed row's `lastError` is what THIS attempt set, not
 * a leftover from an earlier one, so checking timestamps rather than
 * "is `lastError` non-null" is not just equivalent-but-more-verbose here —
 * it is the same non-fragile invariant that predicate depends on, restated
 * on the client for the same reason.
 *
 * Anything else — succeeded, and that success is the most recent attempt —
 * is "ok".
 */
export function deriveConfluencePageStatus(row: ConfluencePageStatusInput): ConfluencePageStatus {
  if (row.lastSuccessAt === null) {
    return "never_indexed";
  }
  if (row.lastSuccessAt < row.lastAttemptedAt) {
    return "failed";
  }
  return "ok";
}
