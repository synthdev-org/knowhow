// accounts/app's thin authorize-then-delegate wrapper around identity/'s
// ApiKeyRevoker port (spec-accounts.md amendment 2).
//
// Naming-collision note (task instructions): identity/'s own barrel exports
// a class ALSO named `RevokeApiKey`. accounts/'s own class here is named
// `RevokeAccountApiKey` in this module's barrel to keep both importable in
// the same file without an alias.

import type { ApiKeyRevoker } from "@knowhow/identity";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface RevokeAccountApiKeyDeps {
  apiKeyRevoker: ApiKeyRevoker;
}

export interface RevokeAccountApiKeyInput {
  actingRole: Role;
  tenantId: string;
  keyId: string;
}

export class RevokeAccountApiKey {
  constructor(private readonly deps: RevokeAccountApiKeyDeps) {}

  async execute(input: RevokeAccountApiKeyInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "ApiKey");
    return this.deps.apiKeyRevoker.revoke({ tenantId: input.tenantId, keyId: input.keyId });
  }
}
