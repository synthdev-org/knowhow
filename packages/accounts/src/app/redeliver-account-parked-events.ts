// accounts/app's thin authorize-then-delegate wrapper around
// connectors/webhook's RedeliverParkedEvents use case (docs/specs/spec-
// connector-health.md Decision 2/3: "accounts/app adds ... each a thin
// authorize-then-delegate wrapper (assertCan(ability, 'manage',
// 'ConnectorHealth')) around the [...] use cases from Decision 3 — no
// re-implementation of the read/write logic in accounts/"). Mirrors
// retry-account-connector-sync.ts's exact shape.
//
// Naming (plan-deliver-connector-health.md Assumption A5): named
// `RedeliverAccountParkedEvents`, NOT `RedeliverParkedEvents` —
// connectors/webhook's own barrel already exports a class of that exact
// name, and this file imports it, so re-using the name here would collide
// the same way `GetAccountWebhookContainerHealth`/`RetryAccountConnectorSync`
// were each renamed to avoid colliding with their own connector modules'
// same-named classes.

import type { RedeliverParkedEvents, RedeliverParkedEventsResult } from "@knowhow/connectors-webhook";

import { assertCan, CONNECTOR_HEALTH_ACTION, CONNECTOR_HEALTH_SUBJECT, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface RedeliverAccountParkedEventsDeps {
  redeliverParkedEvents: Pick<RedeliverParkedEvents, "execute">;
}

export interface RedeliverAccountParkedEventsInput {
  actingRole: Role;
  tenantId: string;
  /** The webhook container's id — same field name convention as
   *  `DisableAccountWebhookContainerInput`/`GetAccountWebhookContainerHealthInput`'s
   *  own `id`/`containerId`. */
  id: string;
}

export class RedeliverAccountParkedEvents {
  constructor(private readonly deps: RedeliverAccountParkedEventsDeps) {}

  async execute(input: RedeliverAccountParkedEventsInput): Promise<RedeliverParkedEventsResult> {
    assertCan(defineAbilityFor(input.actingRole), CONNECTOR_HEALTH_ACTION, CONNECTOR_HEALTH_SUBJECT);
    return this.deps.redeliverParkedEvents.execute(input.tenantId, input.id);
  }
}
