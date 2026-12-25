// Driven port (architecture rule 3 — owned by domain, implemented by
// adapters/postgres). identity/app's ApiKeyResolver calls out through this;
// spec-identity.md refers to this axis generically as "CredentialStore
// driven ports (ApiKeyStore, WikiIngressStore)" — only `ApiKeyStore` is
// built this phase, since `WikiRequestResolver`/`WikiIngressStore` are
// Phase 6 (their only consumer does not exist yet).

import type { AccessLevel } from "./principal.js";

export type ApiKeyStatus = "active" | "revoked";

/**
 * The row `identity.resolve_api_key`'s SECURITY DEFINER function returns on a
 * hit — only the matched principal fields, never the stored hash itself
 * (spec-identity.md "RLS vs. resolution-before-tenant-context"). `status` is
 * still surfaced here rather than filtered inside the SQL function, because
 * `ApiKeyResolver` (not the store) owns the "revoked -> unauthenticated"
 * business rule (rule-testing: business logic belongs at the cheapest
 * testable layer, faked here without Postgres).
 */
export interface ApiKeyRecord {
  tenantId: string;
  accessLevel: AccessLevel;
  subject: string;
  status: ApiKeyStatus;
  /** Present only when the key carries a default scope set (Phase 7, plan-rag-gaps-2026-12.md). */
  defaultScopes?: string[];
}

export interface ApiKeyStore {
  /**
   * Looks up an API key by the hash of its presented token (never the
   * plaintext token — `identity.api_key.key_hash` never stores it either).
   * Returns `null` on a miss. Only plain data crosses this port (rule 10).
   */
  findByTokenHash(tokenHash: Buffer): Promise<ApiKeyRecord | null>;
}
