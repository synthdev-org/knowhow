// DeleteDocument use case (plan-phase-2.md "Ingest use cases — DeleteDocument").

import type { TenantResolver } from "@knowhow/tenancy";

import type { DocumentStore } from "../domain/ports.js";
import { assertTenantUsable } from "./tenant-usability.js";

export interface DeleteDocumentDeps {
  tenantResolver: TenantResolver;
  documentStore: DocumentStore;
}

/**
 * Idempotent no-op on an already-absent `(tenantID, source, sourceID)` — a
 * no-op success, not an error (architecture rule 12). Delegates the actual
 * deletion (and its `ON DELETE CASCADE`/polymorphic-row cleanup) to
 * `DocumentStore.deleteDocument`, which already implements that idempotency;
 * this use case's own responsibility is only the tenant-usability check.
 *
 * Throws only on DB/infrastructure error or a tenant-unusable
 * `TenantResolver` result — checked before `documentStore` is ever called.
 */
export class DeleteDocument {
  constructor(private readonly deps: DeleteDocumentDeps) {}

  async execute(tenantID: string, source: string, sourceID: string): Promise<void> {
    await assertTenantUsable(this.deps.tenantResolver, tenantID, "delete document");
    await this.deps.documentStore.deleteDocument(tenantID, source, sourceID);
  }
}
