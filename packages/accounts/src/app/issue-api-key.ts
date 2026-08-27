// accounts/app's thin authorize-then-delegate wrapper around identity/'s
// ApiKeyIssuer port (spec-accounts.md amendment 2 — accounts/ authorizes,
// identity/ still exclusively owns identity.api_key, architecture rule 11).
//
// Naming-collision note (task instructions): identity/'s own barrel exports
// a class ALSO named `IssueApiKey` with a different shape (it just delegates
// with no authorization check, since identity/ has no role concept).
// accounts/'s own class here is named `IssueAccountApiKey` in this module's
// barrel to keep both importable in the same file without an alias.

import type { AccessLevel, ApiKeyIssuer, IssuedApiKey } from "@knowhow/identity";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface IssueAccountApiKeyDeps {
  apiKeyIssuer: ApiKeyIssuer;
}

export interface IssueAccountApiKeyInput {
  actingRole: Role;
  tenantId: string;
  accessLevel: AccessLevel;
  subject: string;
}

export class IssueAccountApiKey {
  constructor(private readonly deps: IssueAccountApiKeyDeps) {}

  async execute(input: IssueAccountApiKeyInput): Promise<IssuedApiKey> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "ApiKey");
    return this.deps.apiKeyIssuer.issue({
      tenantId: input.tenantId,
      accessLevel: input.accessLevel,
      subject: input.subject,
    });
  }
}
