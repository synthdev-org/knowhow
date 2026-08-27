// accounts/app's thin authorize-then-delegate wrapper around identity/'s
// ApiKeyLister port (spec-accounts.md amendment 2).
//
// Naming-collision note (task instructions): identity/'s own barrel exports
// a class ALSO named `ListApiKeys`. accounts/'s own class here is named
// `ListAccountApiKeys` in this module's barrel to keep both importable in
// the same file without an alias.

import type { ApiKeyLister, ApiKeySummary } from "@knowhow/identity";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface ListAccountApiKeysDeps {
  apiKeyLister: ApiKeyLister;
}

export interface ListAccountApiKeysInput {
  actingRole: Role;
  tenantId: string;
}

export class ListAccountApiKeys {
  constructor(private readonly deps: ListAccountApiKeysDeps) {}

  async execute(input: ListAccountApiKeysInput): Promise<ApiKeySummary[]> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "ApiKey");
    return this.deps.apiKeyLister.list({ tenantId: input.tenantId });
  }
}
