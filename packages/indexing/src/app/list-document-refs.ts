// ListDocumentRefs use case (plan-phase-2.md "Ingest use cases —
// ListDocumentRefs"). Thin delegation to DocumentStore — the narrow read the
// sweep-diff backstop binds to (architecture rule 14 — a purpose-built port,
// not a widening of the future IndexQuery read port).

import type { TenantResolver } from "@knowhow/tenancy";

import type { DocumentRef } from "../domain/dtos.js";
import type { DocumentStore } from "../domain/ports.js";
import { assertTenantUsable } from "./tenant-usability.js";

export interface ListDocumentRefsDeps {
  tenantResolver: TenantResolver;
  documentStore: DocumentStore;
}

/**
 * Returns every currently-indexed `sourceID` for `(tenantID, source)`. Thin
 * delegation to `DocumentStore.listDocumentRefs` after the tenant-usability
 * check; throws only on DB/infrastructure error or a tenant-unusable
 * `TenantResolver` result.
 */
export class ListDocumentRefs {
  constructor(private readonly deps: ListDocumentRefsDeps) {}

  async execute(tenantID: string, source: string): Promise<DocumentRef[]> {
    await assertTenantUsable(this.deps.tenantResolver, tenantID, "list document refs");
    return this.deps.documentStore.listDocumentRefs(tenantID, source);
  }
}
