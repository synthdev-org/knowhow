// accounts/app's thin authorize-then-delegate wrapper around
// connectors/webhook's GetWebhookContainerHealth use case (spec-webhook-
// connector.md "Durable inbox" — the health surface "exposed through the
// same management plane that created the container"). Gated by the SAME
// `manage WebhookContainer` CASL rule as the three container-admin wrappers
// — a read, not a management action, but only admins interact with webhook
// containers at all today; no separate "read" ability is named anywhere in
// the spec.
//
// Naming-collision note (mirrors create-webhook-container.ts's own
// precedent): connectors/webhook's own barrel exports a class ALSO named
// `GetWebhookContainerHealth`. accounts/'s own class here is named
// `GetAccountWebhookContainerHealth` to keep both importable in the same
// file without an alias.

import type { GetWebhookContainerHealth, WebhookContainerHealth } from "@knowhow/connectors-webhook";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface GetAccountWebhookContainerHealthDeps {
  getWebhookContainerHealth: Pick<GetWebhookContainerHealth, "execute">;
}

export interface GetAccountWebhookContainerHealthInput {
  actingRole: Role;
  tenantId: string;
  containerId: string;
}

export class GetAccountWebhookContainerHealth {
  constructor(private readonly deps: GetAccountWebhookContainerHealthDeps) {}

  async execute(input: GetAccountWebhookContainerHealthInput): Promise<WebhookContainerHealth | null> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "WebhookContainer");
    return this.deps.getWebhookContainerHealth.execute({ tenantId: input.tenantId, containerId: input.containerId });
  }
}
