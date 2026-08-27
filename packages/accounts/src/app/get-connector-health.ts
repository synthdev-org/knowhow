// accounts/app's thin authorize-then-delegate wrapper around
// connectors/runtime's ListConnectorHealth use case (docs/specs/spec-
// connector-health.md Decision 2: "accounts/app adds GetConnectorHealth and
// GetWebhookHealth, each a thin authorize-then-delegate wrapper
// (assertCan(ability, 'read', 'ConnectorHealth')) around the two ports from
// Decision 1 — no re-implementation of the read logic in accounts/"). Mirrors
// get-license-status.ts's exact shape. No naming collision with
// connectors/runtime's own barrel (unlike the three mutating wrappers WP5
// adds — plan-deliver-connector-health.md Assumption A5), so this class
// keeps Decision 2's literal name.

import type { ConnectorHealthSummary, ListConnectorHealth } from "@knowhow/connectors-runtime";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface GetConnectorHealthDeps {
  listConnectorHealth: Pick<ListConnectorHealth, "execute">;
}

export interface GetConnectorHealthInput {
  actingRole: Role;
  tenantId: string;
}

export class GetConnectorHealth {
  constructor(private readonly deps: GetConnectorHealthDeps) {}

  async execute(input: GetConnectorHealthInput): Promise<ConnectorHealthSummary[]> {
    assertCan(defineAbilityFor(input.actingRole), "read", "ConnectorHealth");
    return this.deps.listConnectorHealth.execute(input.tenantId);
  }
}
