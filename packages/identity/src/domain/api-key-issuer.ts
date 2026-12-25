// Additive freeze-#1 port (docs/plans/plan-phase-4.md "Additive management
// use cases"; spec-identity.md Non-goals — "identity/app exposes whatever use
// cases its consumers need (starting with resolve, plus management use cases
// for issue/revoke)"). A NEW port, sibling to `IdentityResolver` in this same
// domain package — not a signature change to the already-frozen
// `IdentityResolver` (architecture.md "Designing for extraction").
//
// Exists specifically so the M2 system E2E (apps/server) can mint a real
// `identity.api_key` row bound to a seeded tenant through identity/'s own
// public surface, never raw SQL against another module's schema
// (rule-testing rule 8).

import type { AccessLevel } from "./principal.js";

/** Plain DTO in (architecture rule 10). */
export interface IssueApiKeyInput {
  tenantId: string;
  accessLevel: AccessLevel;
  subject: string;
  /** Optional default scope tags for the key (admin-issued only; see default-scopes.ts). Absent = no default. */
  defaultScopes?: string[];
}

/**
 * Plain DTO out. `token` is the RAW, presentable bearer credential — the
 * ONLY place it is ever visible; `identity.api_key.key_hash` stores only its
 * hash (`hashApiKeyToken`), never the plaintext (spec-identity.md "Data
 * ownership and schema").
 */
export interface IssuedApiKey {
  id: string;
  token: string;
  tenantId: string;
  accessLevel: AccessLevel;
  subject: string;
}

/**
 * Driven port (architecture rule 3) for minting a new API key. A distinct,
 * narrow door from `IdentityResolver` (architecture rule 14) — issuance and
 * resolution are different consumer needs even though both touch
 * `identity.api_key`.
 */
export interface ApiKeyIssuer {
  issue(input: IssueApiKeyInput): Promise<IssuedApiKey>;
}
