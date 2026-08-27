// accounts/app's thin authorize-then-delegate wrapper around identity/'s
// OAuthClientRevoker port (docs/plans/plan-oidc-machine-credentials.md
// Phase 3).
//
// Naming-collision note (task instructions): identity/'s own barrel exports
// no same-named `RevokeOAuthClient` class, but this module still follows the
// ApiKey/WebhookToken trios' own `RevokeAccount*` naming convention for
// consistency (revoke-api-key.ts/revoke-webhook-token.ts's own header
// comments).

import type { OAuthClientRevoker } from "@knowhow/identity";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface RevokeAccountOAuthClientDeps {
  oauthClientRevoker: OAuthClientRevoker;
}

export interface RevokeAccountOAuthClientInput {
  actingRole: Role;
  tenantId: string;
  id: string;
}

export class RevokeAccountOAuthClient {
  constructor(private readonly deps: RevokeAccountOAuthClientDeps) {}

  async execute(input: RevokeAccountOAuthClientInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "OAuthClient");
    return this.deps.oauthClientRevoker.revoke({ tenantId: input.tenantId, id: input.id });
  }
}
