// accounts/app's thin authorize-then-delegate wrapper around identity/'s
// OAuthClientLister port (docs/plans/plan-oidc-machine-credentials.md
// Phase 3).
//
// Naming-collision note (task instructions): identity/'s own barrel exports
// no same-named `ListOAuthClients` class, but this module still follows the
// ApiKey/WebhookToken trios' own `ListAccount*` naming convention for
// consistency (list-api-keys.ts/list-webhook-tokens.ts's own header
// comments).

import type { OAuthClientLister, OAuthClientRecord } from "@knowhow/identity";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface ListAccountOAuthClientsDeps {
  oauthClientLister: OAuthClientLister;
}

export interface ListAccountOAuthClientsInput {
  actingRole: Role;
  tenantId: string;
}

export class ListAccountOAuthClients {
  constructor(private readonly deps: ListAccountOAuthClientsDeps) {}

  async execute(input: ListAccountOAuthClientsInput): Promise<OAuthClientRecord[]> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "OAuthClient");
    return this.deps.oauthClientLister.list({ tenantId: input.tenantId });
  }
}
