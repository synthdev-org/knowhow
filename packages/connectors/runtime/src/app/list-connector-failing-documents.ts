// Admin diagnostics: which documents of one connector container are currently failing
// (docs/specs/spec-connector-health.md diagnostic amendment). Read-only; reads only the
// connector_document_status port this module owns.

import type { DocumentStatusStore } from "../domain/document-status.js";
import { classifyError, type ConnectorErrorClass } from "../domain/error-class.js";
import { sanitizeLastError } from "../domain/sanitize-last-error.js";
import { DocumentStatusLimitExceededError, MAX_DOCUMENT_STATUS_LIMIT } from "./list-document-status.js";

export interface FailingDocumentSummary {
  /** Instance-qualified (`{connectorInstance}:{sourceId}`). */
  readonly sourceId: string;
  readonly title: string | null;
  readonly lastAttemptedAt: string;
  /** Sanitized. */
  readonly lastError: string | null;
  readonly errorClass: ConnectorErrorClass | null;
}

export interface ListConnectorFailingDocumentsResult {
  readonly documents: readonly FailingDocumentSummary[];
  /** All currently failing documents of the container, not just the returned ones. */
  readonly total: number;
}

export class ListConnectorFailingDocuments {
  // eslint-disable-next-line no-unused-vars -- TS parameter property, read as `this.deps`
  constructor(private readonly deps: { documentStatusStore: Pick<DocumentStatusStore, "listFailingByContainer"> }) {}

  async execute(tenantId: string, connectorInstance: string, containerKey: string, limit: number): Promise<ListConnectorFailingDocumentsResult> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new DocumentStatusLimitExceededError(limit);
    }
    const { rows, total } = await this.deps.documentStatusStore.listFailingByContainer(
      tenantId,
      connectorInstance,
      containerKey,
      Math.min(limit, MAX_DOCUMENT_STATUS_LIMIT),
    );
    return {
      total,
      documents: rows.map((row) => ({
        sourceId: row.sourceId,
        title: row.title,
        lastAttemptedAt: row.lastAttemptedAt,
        lastError: sanitizeLastError(row.lastError),
        errorClass: classifyError(row.lastError),
      })),
    };
  }
}
