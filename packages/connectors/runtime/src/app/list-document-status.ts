// ListDocumentStatus — connectors/runtime/app's read use case exposing
// connector_document_status to the admin surface (docs/specs/spec-manage-
// confluence-index.md Decision 3; docs/plans/plan-manage-confluence-
// index.md WP2/WP3). Follows the established pattern (`ListConnectorHealth`
// in this same package) — the module that owns the table owns the use case.
//
// The `limit > 50` rejection mirrors `llm-usage`'s `ListUsageEntries`
// Assumption A9 precedent exactly: the port itself must refuse an
// oversized page, not just rely on the UI/HTTP layer happening to never
// ask for one — since any other in-process caller (a CLI, a job, a second
// HTTP surface) could reach this port directly and bypass a UI-only guard.
//
// Maps each row through `sanitizeLastError` (Decision 3's read-boundary
// redaction, reused verbatim — never reimplemented) into a plain
// `DocumentStatusSummary` DTO — architecture rule 10: only plain data
// crosses this port, never the raw `DocumentStatusRow`/ORM-shaped row (in
// practice identical shape here, but the sanitization step is what makes
// it a distinct, read-boundary-safe type).

import { sanitizeLastError } from "../domain/sanitize-last-error.js";
import type { DocumentStatusFilter, DocumentStatusRow, DocumentStatusStore, ListDocumentStatusOpts as DomainListDocumentStatusOpts } from "../domain/document-status.js";

/** Server-side cap on `ListDocumentStatusOpts.limit` — matches
 *  docs/specs/spec-manage-confluence-index.md's Performance NFR ("default
 *  page size 50") and Decision 3's own "server-clamped to a maximum of
 *  50... regardless of what a caller requests." */
export const MAX_DOCUMENT_STATUS_LIMIT = 50;

/** Thrown when `opts.limit` is not a positive integer. A caller-supplied
 *  limit above `MAX_DOCUMENT_STATUS_LIMIT` is clamped down, not rejected
 *  (Decision 3: "server-clamped to a maximum of 50 ... regardless of what
 *  a caller requests") — unlike the upper bound, `< 1`/non-integer values
 *  have no sane clamp target, so those still reach the same enforcement
 *  shape `UsageEntriesLimitExceededError` uses. A later HTTP boundary
 *  (`accounts/adapters/http`) maps this to a `400`. */
export class DocumentStatusLimitExceededError extends Error {
  constructor(readonly limit: number) {
    super(`requested limit ${limit} is outside the allowed range of 1 to ${MAX_DOCUMENT_STATUS_LIMIT}`);
    this.name = "DocumentStatusLimitExceededError";
  }
}

/** Plain DTO — one row per document a tenant/source owns in
 *  `connector_document_status`. */
export interface DocumentStatusSummary {
  readonly sourceId: string;
  readonly containerKey: string;
  readonly spaceKey: string | null;
  readonly title: string | null;
  readonly lastAttemptedAt: string;
  readonly lastSuccessAt: string | null;
  /** Sanitized (Decision 3) — never the raw value from
   *  `connector_document_status`. */
  readonly lastError: string | null;
}

export type ListDocumentStatusOpts = DomainListDocumentStatusOpts;

export interface ListDocumentStatusPage {
  readonly rows: readonly DocumentStatusSummary[];
  readonly nextCursor?: string;
}

export interface ListDocumentStatusDeps {
  documentStatusStore: Pick<DocumentStatusStore, "listByTenant">;
}

function toDocumentStatusSummary(row: DocumentStatusRow): DocumentStatusSummary {
  return {
    sourceId: row.sourceId,
    containerKey: row.containerKey,
    spaceKey: row.spaceKey,
    title: row.title,
    lastAttemptedAt: row.lastAttemptedAt,
    lastSuccessAt: row.lastSuccessAt,
    lastError: sanitizeLastError(row.lastError),
  };
}

export class ListDocumentStatus {
  constructor(private readonly deps: ListDocumentStatusDeps) {}

  async execute(tenantId: string, source: string, opts: ListDocumentStatusOpts): Promise<ListDocumentStatusPage> {
    // `Number.isInteger` (mirrors ListUsageEntries's own code-review fix) —
    // a finite-but-fractional limit (e.g. 2.5) must not sail through to the
    // SQL `LIMIT` parameter, where Postgres would reject it with a raw
    // driver error a use-case-level typed error is meant to prevent.
    if (!Number.isInteger(opts.limit) || opts.limit < 1) {
      throw new DocumentStatusLimitExceededError(opts.limit);
    }
    // Decision 3: clamp, don't reject — the only caller today (the admin
    // report) always sends 50, but any other in-process caller sending a
    // larger limit gets a correct, clamped page rather than a 400.
    const limit = Math.min(opts.limit, MAX_DOCUMENT_STATUS_LIMIT);

    const page = await this.deps.documentStatusStore.listByTenant(tenantId, source, {
      cursor: opts.cursor,
      limit,
      filter: opts.filter,
    });

    const result: ListDocumentStatusPage = { rows: page.rows.map(toDocumentStatusSummary) };
    if (page.nextCursor !== undefined) {
      return { ...result, nextCursor: page.nextCursor };
    }
    return result;
  }
}

export type { DocumentStatusFilter } from "../domain/document-status.js";
