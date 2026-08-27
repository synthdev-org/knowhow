// accounts/app's thin authorize-then-delegate wrapper around identity/'s
// WebhookTokenRevoker port. Same pattern as issue-webhook-token.ts — see its
// header comment for the naming-collision rationale (no rename needed;
// identity/ exports no app-layer class named `RevokeWebhookToken`).
// Idempotent, per `WebhookTokenRevoker.revoke`'s own doc comment — revoking
// an already-revoked (or unknown) token succeeds silently; this wrapper adds
// no retry/idempotency logic of its own because the port already provides it.

import type { WebhookTokenRevoker } from "@knowhow/identity";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface RevokeWebhookTokenDeps {
  webhookTokenRevoker: WebhookTokenRevoker;
}

export interface RevokeWebhookTokenInput {
  actingRole: Role;
  tenantId: string;
  tokenId: string;
}

export class RevokeWebhookToken {
  constructor(private readonly deps: RevokeWebhookTokenDeps) {}

  async execute(input: RevokeWebhookTokenInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "WebhookToken");
    return this.deps.webhookTokenRevoker.revoke({
      tenantId: input.tenantId,
      tokenId: input.tokenId,
    });
  }
}
