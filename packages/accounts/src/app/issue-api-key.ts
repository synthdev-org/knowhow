/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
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
  /** identity_credential_default_scopes_total, incremented when a key is issued with a default. */
  defaultScopesIssued?: { add(value: number, attributes?: Record<string, string>): void };
}

export interface IssueAccountApiKeyInput {
  actingRole: Role;
  tenantId: string;
  accessLevel: AccessLevel;
  subject: string;
  /** Admin-only by construction: this use case already requires `manage ApiKey`. */
  defaultScopes?: string[];
}

export class IssueAccountApiKey {
  constructor(private readonly deps: IssueAccountApiKeyDeps) {}

  async execute(input: IssueAccountApiKeyInput): Promise<IssuedApiKey> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "ApiKey");
    const issued = await this.deps.apiKeyIssuer.issue({
      tenantId: input.tenantId,
      accessLevel: input.accessLevel,
      subject: input.subject,
      ...(input.defaultScopes ? { defaultScopes: input.defaultScopes } : {}),
    });
    if (input.defaultScopes) this.deps.defaultScopesIssued?.add(1, { credential: "api_key" });
    return issued;
  }
}
