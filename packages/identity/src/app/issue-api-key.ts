// identity/app's management use case (docs/plans/plan-phase-4.md "Additive
// management use cases"; spec-identity.md Non-goals — "management use cases
// for issue/revoke"). Orchestrates the `ApiKeyIssuer` port — identity/'s own
// public surface for minting a credential. Exists specifically so the M2
// system E2E can seed its API-key fixture through a public entry point,
// never raw SQL against identity/'s internals (rule-testing rule 8).
// Additive to the already-frozen `IdentityResolver` port — a new class/port,
// not a signature change to it.

import type { ApiKeyIssuer, IssuedApiKey, IssueApiKeyInput } from "../domain/api-key-issuer.js";

export interface IssueApiKeyDeps {
  apiKeyIssuer: ApiKeyIssuer;
}

export class IssueApiKey {
  constructor(private readonly deps: IssueApiKeyDeps) {}

  async execute(input: IssueApiKeyInput): Promise<IssuedApiKey> {
    return this.deps.apiKeyIssuer.issue(input);
  }
}
