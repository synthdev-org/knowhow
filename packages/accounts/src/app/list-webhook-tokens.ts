// accounts/app's thin authorize-then-delegate wrapper around identity/'s
// WebhookTokenLister port. Same pattern as issue-webhook-token.ts — see its
// header comment for the naming-collision rationale (no rename needed;
// identity/ exports no app-layer class named `ListWebhookTokens`).

import type { WebhookTokenLister, WebhookTokenSummary } from "@knowhow/identity";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface ListWebhookTokensDeps {
  webhookTokenLister: WebhookTokenLister;
}

export interface ListWebhookTokensInput {
  actingRole: Role;
  tenantId: string;
}

export class ListWebhookTokens {
  constructor(private readonly deps: ListWebhookTokensDeps) {}

  async execute(input: ListWebhookTokensInput): Promise<WebhookTokenSummary[]> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "WebhookToken");
    return await this.deps.webhookTokenLister.list({ tenantId: input.tenantId });
  }
}
