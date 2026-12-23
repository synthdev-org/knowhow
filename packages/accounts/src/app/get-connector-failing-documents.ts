// accounts/app's thin authorize-then-delegate wrapper around connectors/runtime's
// ListConnectorFailingDocuments (docs/specs/spec-connector-health.md diagnostic amendment).
// Admin-only: `read ConnectorDiagnostics`.

import type { ListConnectorFailingDocuments, ListConnectorFailingDocumentsResult } from "@knowhow/connectors-runtime";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface GetConnectorFailingDocumentsDeps {
  listConnectorFailingDocuments: Pick<ListConnectorFailingDocuments, "execute">;
}

export interface GetConnectorFailingDocumentsInput {
  actingRole: Role;
  tenantId: string;
  connectorInstance: string;
  containerKey: string;
  limit: number;
}

export class GetConnectorFailingDocuments {
  // eslint-disable-next-line no-unused-vars -- TS parameter property, read as `this.deps`
  constructor(private readonly deps: GetConnectorFailingDocumentsDeps) {}

  async execute(input: GetConnectorFailingDocumentsInput): Promise<ListConnectorFailingDocumentsResult> {
    assertCan(defineAbilityFor(input.actingRole), "read", "ConnectorDiagnostics");
    // `await` keeps a sync `assertCan` throw above and any rejection here on one async path.
    return await this.deps.listConnectorFailingDocuments.execute(input.tenantId, input.connectorInstance, input.containerKey, input.limit);
  }
}
