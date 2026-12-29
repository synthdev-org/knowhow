// accounts/app's thin authorize-then-delegate wrapper around
// connectors/webhook's WebhookContainerAdmin.disable port. Same pattern as
// create-webhook-container.ts — see its header comment for the naming-
// collision rationale (connectors/webhook's own barrel exports a class ALSO
// named `DisableWebhookContainer`, so this wrapper is named
// `DisableAccountWebhookContainer`). Idempotent, per
// `WebhookContainerAdmin.disable`'s own doc comment — disabling an
// already-disabled container succeeds silently; this wrapper adds no
// retry/idempotency logic of its own because the port already provides it.

import type { WebhookContainerAdmin } from "@knowhow/connectors-webhook";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface DisableAccountWebhookContainerDeps {
  webhookContainerAdmin: WebhookContainerAdmin;
}

export interface DisableAccountWebhookContainerInput {
  actingRole: Role;
  tenantId: string;
  id: string;
}

export class DisableAccountWebhookContainer {
  constructor(private readonly deps: DisableAccountWebhookContainerDeps) {}

  async execute(input: DisableAccountWebhookContainerInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "WebhookContainer");
    return await this.deps.webhookContainerAdmin.disable({
      tenantId: input.tenantId,
      id: input.id,
    });
  }
}
