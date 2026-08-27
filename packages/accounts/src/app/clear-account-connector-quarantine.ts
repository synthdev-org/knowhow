// accounts/app's thin authorize-then-delegate wrapper around
// connectors/runtime's ClearConnectorQuarantine use case (docs/specs/spec-
// connector-health.md Decision 2/3). Mirrors retry-account-connector-
// sync.ts's exact shape immediately above/beside it.
//
// Naming (plan-deliver-connector-health.md Assumption A5): named
// `ClearAccountConnectorQuarantine`, NOT `ClearConnectorQuarantine` — same
// collision-avoidance rename as `RetryAccountConnectorSync`'s own header
// comment explains.

import type { ClearConnectorQuarantine, ClearConnectorQuarantineResult } from "@knowhow/connectors-runtime";

import { assertCan, CONNECTOR_HEALTH_ACTION, CONNECTOR_HEALTH_SUBJECT, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface ClearAccountConnectorQuarantineDeps {
  clearConnectorQuarantine: Pick<ClearConnectorQuarantine, "execute">;
}

export interface ClearAccountConnectorQuarantineInput {
  actingRole: Role;
  tenantId: string;
  connectorInstance: string;
  containerKey: string;
}

export class ClearAccountConnectorQuarantine {
  constructor(private readonly deps: ClearAccountConnectorQuarantineDeps) {}

  async execute(input: ClearAccountConnectorQuarantineInput): Promise<ClearConnectorQuarantineResult> {
    assertCan(defineAbilityFor(input.actingRole), CONNECTOR_HEALTH_ACTION, CONNECTOR_HEALTH_SUBJECT);
    return this.deps.clearConnectorQuarantine.execute(input.tenantId, input.connectorInstance, input.containerKey);
  }
}
