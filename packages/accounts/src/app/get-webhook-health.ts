// accounts/app's thin authorize-then-delegate wrapper around
// connectors/webhook's ListWebhookContainerHealth use case (docs/specs/spec-
// connector-health.md Decision 2: "accounts/app adds GetConnectorHealth and
// GetWebhookHealth, each a thin authorize-then-delegate wrapper
// (assertCan(ability, 'read', 'ConnectorHealth')) around the two ports from
// Decision 1 — no re-implementation of the read logic in accounts/"). Mirrors
// get-connector-health.ts's exact shape. No naming collision with
// connectors/webhook's own barrel (that module exports `GetWebhookContainerHealth`,
// a DIFFERENT class — the single-container read — not `GetWebhookHealth`),
// so this class keeps Decision 2's literal name, same as GetConnectorHealth.

import type { ListWebhookContainerHealth, WebhookContainerHealthSummary } from "@knowhow/connectors-webhook";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface GetWebhookHealthDeps {
  listWebhookContainerHealth: Pick<ListWebhookContainerHealth, "execute">;
}

export interface GetWebhookHealthInput {
  actingRole: Role;
  tenantId: string;
}

export class GetWebhookHealth {
  constructor(private readonly deps: GetWebhookHealthDeps) {}

  async execute(input: GetWebhookHealthInput): Promise<WebhookContainerHealthSummary[]> {
    assertCan(defineAbilityFor(input.actingRole), "read", "ConnectorHealth");
    return this.deps.listWebhookContainerHealth.execute(input.tenantId);
  }
}
