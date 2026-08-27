// DisableWebhookContainer — implements `WebhookContainerAdmin.disable`. No
// field validation (there is nothing to validate — the input is just an id);
// the only domain rule is the `404` mapping for an unknown container, per
// the management-call error taxonomy.

import { WebhookContainerNotFoundError } from "../domain/errors.js";
import type { DisableWebhookContainerInput } from "../domain/webhook-container-admin.js";
import type { WebhookContainerStore } from "../domain/webhook-container-store.js";

export interface DisableWebhookContainerDeps {
  webhookContainerStore: Pick<WebhookContainerStore, "disable">;
}

export class DisableWebhookContainer {
  constructor(private readonly deps: DisableWebhookContainerDeps) {}

  async execute(input: DisableWebhookContainerInput): Promise<void> {
    const found = await this.deps.webhookContainerStore.disable(input.tenantId, input.id);
    if (!found) {
      throw new WebhookContainerNotFoundError(input.id);
    }
  }
}
