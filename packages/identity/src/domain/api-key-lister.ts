// Additive sibling port to ApiKeyIssuer (spec-accounts.md "Required
// amendments to other specs — APPLIED" #2, amending spec-identity.md's
// Non-goals: "management use cases for issue/revoke" anticipated `list` and
// `revoke` as narrow siblings, not a god-interface — architecture rule 14).
// A NEW port, sibling to `ApiKeyIssuer`/`IdentityResolver` in this same
// domain package — not a signature change to either.
//
// Exists so `accounts/app`'s `ListApiKeys` use case can list a tenant's API
// keys through identity/'s own public surface, never raw SQL against
// another module's schema (rule-testing rule 8; architecture rule 11 — one
// data owner).

import type { AccessLevel } from "./principal.js";
import type { ApiKeyStatus } from "./api-key-store.js";

/**
 * Plain DTO out (architecture rule 10). Deliberately NEVER includes
 * `keyHash`/the raw token — the raw token is unrecoverable by design
 * (spec-accounts.md amendment 2); this is a summary for a management UI,
 * not a credential.
 */
export interface ApiKeySummary {
  id: string;
  tenantId: string;
  accessLevel: AccessLevel;
  subject: string;
  status: ApiKeyStatus;
  createdAt: string;
  lastUsedAt: string | null;
  /** Present only when the key carries a default scope set (plan-rag-gaps-2026-12.md Phase 7). */
  defaultScopes?: string[];
}

/**
 * Driven port (architecture rule 3) for listing a tenant's API keys. A
 * distinct, narrow door from `ApiKeyIssuer`/`IdentityResolver` (architecture
 * rule 14) — listing is a different consumer need even though all three
 * touch `identity.api_key`.
 */
export interface ApiKeyLister {
  list(input: { tenantId: string }): Promise<ApiKeySummary[]>;
}
