// accounts/app's thin authorize-then-delegate wrapper around identity/'s
// WebhookTokenIssuer port (spec-webhook-connector.md "Auth — decision 1" —
// "Three narrow management ports mirroring the API-key trio spec-accounts.md
// already uses"; plan-deliver-webhook-connector.md "Phase 3" — no new
// authorization or validation logic lives here).
//
// Naming-collision note (task instructions, mirrors issue-api-key.ts's own
// precedent): unlike identity/'s ApiKeyIssuer (which has a same-named
// `IssueApiKey` app-layer sibling class in identity/'s own barrel), identity/
// exports no app-layer class named `IssueWebhookToken` — only the
// `WebhookTokenIssuer` port and its `PgWebhookTokenIssuer` Postgres adapter.
// No rename is needed here to keep both modules' barrels importable side by
// side.

import type { IssuedWebhookToken, WebhookTokenIssuer } from "@knowhow/identity";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface IssueWebhookTokenDeps {
  webhookTokenIssuer: WebhookTokenIssuer;
}

export interface IssueWebhookTokenInput {
  actingRole: Role;
  tenantId: string;
  containerId: string;
}

export class IssueWebhookToken {
  constructor(private readonly deps: IssueWebhookTokenDeps) {}

  async execute(input: IssueWebhookTokenInput): Promise<IssuedWebhookToken> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "WebhookToken");
    return await this.deps.webhookTokenIssuer.issue({
      tenantId: input.tenantId,
      containerId: input.containerId,
    });
  }
}
