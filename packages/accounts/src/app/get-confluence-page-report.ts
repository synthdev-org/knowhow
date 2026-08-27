// GetConfluencePageReport — accounts/app's thin, two-port-composing wrapper
// combining connectors/runtime's ListDocumentStatus with indexing/'s
// DocumentSummaryReader (docs/specs/spec-manage-confluence-index.md
// Decision 3; docs/plans/plan-manage-confluence-index.md WP3). New
// territory for this module (Ground truth: no existing accounts/app file
// composes two cross-module ports in one use case today) — the "read two
// module-owned ports, compose at the boundary" shape spec-connector-
// health.md's dashboard summary already establishes at the packages/admin
// layer, applied here instead because architecture rules 9/11 forbid a
// live SQL join across connectors/runtime's connector_document_status and
// indexing/'s documents tables.
//
// `assertCan(..., "read", "ConnectorHealth")` reuses the existing ability
// rather than introducing a new `read "ConfluencePages"` subject — an
// accepted tradeoff (both are granted unconditionally to both roles today,
// so behavior is identical either way; see the PRD's Security NFR and this
// plan's WP3 section).
//
// NO PARTIAL RESULTS on a GetDocumentSummaries failure (architecture rule
// 12 — a cross-module port call must be handled as if it could fail
// independently): if getDocumentSummaries rejects, this use case lets the
// rejection propagate as-is to the HTTP handler's existing catch-all
// (mapped to a 503 there), discarding the already-successful
// ListDocumentStatus page rather than returning a partial result.

import type { DocumentStatusFilter, DocumentStatusSummary, ListDocumentStatus } from "@knowhow/connectors-runtime";
import { MAX_DOCUMENT_STATUS_LIMIT } from "@knowhow/connectors-runtime";
import type { DocumentSummaryReader } from "@knowhow/indexing";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

const CONFLUENCE_SOURCE = "confluence";

export interface GetConfluencePageReportDeps {
  listDocumentStatus: Pick<ListDocumentStatus, "execute">;
  /** DocumentSummaryReader (indexing/'s exported cross-module port) —
   * never DocumentStore directly (architecture rules 3/11/14). The
   * composition root wires indexing/'s GetDocumentSummaries use case here. */
  getDocumentSummaries: Pick<DocumentSummaryReader, "getSummariesByIds">;
}

export interface GetConfluencePageReportInput {
  actingRole: Role;
  tenantId: string;
  cursor?: string;
  limit: number;
  filter?: DocumentStatusFilter;
}

/** DocumentStatusSummary (ListDocumentStatus's row shape) plus the one
 * field only indexing/ knows: `sourceUrl` (GetDocumentSummaries's canonical
 * link, per Decision 2's own rationale for keeping `source_url` indexing-
 * owned rather than denormalizing a third time onto
 * `connector_document_status`). */
export type ConfluencePageReportRow = DocumentStatusSummary & {
  readonly sourceUrl: string | null;
};

export interface GetConfluencePageReportPage {
  readonly rows: readonly ConfluencePageReportRow[];
  readonly nextCursor?: string;
}

export class GetConfluencePageReport {
  constructor(private readonly deps: GetConfluencePageReportDeps) {}

  async execute(input: GetConfluencePageReportInput): Promise<GetConfluencePageReportPage> {
    assertCan(defineAbilityFor(input.actingRole), "read", "ConnectorHealth");

    const statusPage = await this.deps.listDocumentStatus.execute(input.tenantId, CONFLUENCE_SOURCE, {
      cursor: input.cursor,
      limit: input.limit,
      filter: input.filter,
    });

    // Bounded to at most one report page's worth of ids, defensively, at
    // THIS call site — even if ListDocumentStatus's own <=50 clamp were
    // somehow bypassed (e.g. a misbehaving fake in a test, or a future
    // regression upstream), GetDocumentSummaries must never be asked for
    // more than MAX_DOCUMENT_STATUS_LIMIT ids (Decision 3).
    const sourceIds = statusPage.rows.map((row) => row.sourceId).slice(0, MAX_DOCUMENT_STATUS_LIMIT);

    // A rejection here propagates as-is — no partial result (see this
    // file's header comment).
    const summaries = await this.deps.getDocumentSummaries.getSummariesByIds(input.tenantId, CONFLUENCE_SOURCE, sourceIds);
    const sourceUrlBySourceId = new Map(summaries.map((summary) => [summary.sourceId, summary.sourceUrl] as const));

    const rows: ConfluencePageReportRow[] = [];
    for (const row of statusPage.rows) {
      const sourceUrl = sourceUrlBySourceId.get(row.sourceId);
      if (sourceUrl === undefined) {
        // `indexing/`'s `documents` table only ever gets a row on a
        // SUCCESSFUL write, so a page that has been attempted but never
        // once succeeded (`lastSuccessAt === null`) legitimately has no
        // matching summary — that is exactly the "Never indexed" case
        // `deriveConfluencePageStatus` (packages/admin) renders, and must
        // still surface in the report, just with a null `sourceUrl`.
        // Only a row that HAS succeeded before (`lastSuccessAt` set) but
        // whose document is now missing indicates the document was
        // deleted from indexing/ between the two reads — that row is
        // omitted, per this file's header comment (no partial/stale link).
        if (row.lastSuccessAt === null) {
          rows.push({ ...row, sourceUrl: null });
        }
        continue;
      }
      rows.push({ ...row, sourceUrl });
    }

    const result: GetConfluencePageReportPage = { rows };
    if (statusPage.nextCursor !== undefined) {
      return { ...result, nextCursor: statusPage.nextCursor };
    }
    return result;
  }
}
