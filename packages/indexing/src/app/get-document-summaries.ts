// GetDocumentSummaries — indexing/app's use case implementing the
// DocumentSummaryReader cross-module port (docs/specs/spec-manage-
// confluence-index.md Decision 3; docs/plans/plan-manage-confluence-
// index.md WP3, Assumption A4). A new, separate, narrow, purpose-built
// port from the connector-facing DocumentIngest (architecture rule 14) —
// accounts/app's GetConfluencePageReport is its only real consumer,
// needing only `sourceUrl` per `sourceId`, bounded to one report page's
// worth of ids (<=50, enforced by the caller, not this class or
// DocumentStore itself).
//
// Copies list-document-refs.ts's tenantResolver-check-then-delegate shape
// exactly: check tenant usability first, then delegate to DocumentStore.
// Method is named `getSummariesByIds` (not `execute`) so this class
// literally implements DocumentSummaryReader — there is no multi-method
// facade here the way DocumentIngestService composes four use cases behind
// DocumentIngest, since this port has exactly one method and exactly one
// real consumer.

import type { TenantResolver } from "@knowhow/tenancy";

import type { DocumentSourceSummary } from "../domain/dtos.js";
import type { DocumentStore, DocumentSummaryReader } from "../domain/ports.js";
import { assertTenantUsable } from "./tenant-usability.js";

export interface GetDocumentSummariesDeps {
  tenantResolver: TenantResolver;
  documentStore: Pick<DocumentStore, "getSummariesByIds">;
}

export class GetDocumentSummaries implements DocumentSummaryReader {
  constructor(private readonly deps: GetDocumentSummariesDeps) {}

  async getSummariesByIds(tenantId: string, source: string, sourceIds: readonly string[]): Promise<DocumentSourceSummary[]> {
    await assertTenantUsable(this.deps.tenantResolver, tenantId, "get document summaries");
    return this.deps.documentStore.getSummariesByIds(tenantId, source, sourceIds);
  }
}
