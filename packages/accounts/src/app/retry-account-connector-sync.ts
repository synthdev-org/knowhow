// accounts/app's thin authorize-then-delegate wrapper around
// connectors/runtime's RetryConnectorSync use case (docs/specs/spec-
// connector-health.md Decision 2/3: "accounts/app adds ... each a thin
// authorize-then-delegate wrapper (assertCan(ability, 'manage',
// 'ConnectorHealth')) around the [...] use cases from Decision 3 — no
// re-implementation of the read/write logic in accounts/"). Mirrors
// get-connector-health.ts's exact shape, `manage` instead of `read`.
//
// Naming (plan-deliver-connector-health.md Assumption A5): named
// `RetryAccountConnectorSync`, NOT `RetryConnectorSync` — connectors/
// runtime's own barrel already exports a class of that exact name, and this
// file imports it, so re-using the name here would collide the same way
// `GetAccountWebhookContainerHealth` was renamed to avoid colliding with
// connectors/webhook's own `GetWebhookContainerHealth`.

import type { RetryConnectorSync, RetryConnectorSyncResult } from "@knowhow/connectors-runtime";

import { assertCan, CONNECTOR_HEALTH_ACTION, CONNECTOR_HEALTH_SUBJECT, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface RetryAccountConnectorSyncDeps {
  retryConnectorSync: Pick<RetryConnectorSync, "execute">;
}

export interface RetryAccountConnectorSyncInput {
  actingRole: Role;
  tenantId: string;
  connectorInstance: string;
  containerKey: string;
}

export class RetryAccountConnectorSync {
  constructor(private readonly deps: RetryAccountConnectorSyncDeps) {}

  async execute(input: RetryAccountConnectorSyncInput): Promise<RetryConnectorSyncResult> {
    assertCan(defineAbilityFor(input.actingRole), CONNECTOR_HEALTH_ACTION, CONNECTOR_HEALTH_SUBJECT);
    return this.deps.retryConnectorSync.execute(input.tenantId, input.connectorInstance, input.containerKey);
  }
}
