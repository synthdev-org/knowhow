// Additive sibling port to ApiKeyIssuer (spec-accounts.md "Required
// amendments to other specs — APPLIED" #2, amending spec-identity.md's
// Non-goals). A NEW port, sibling to `ApiKeyIssuer`/`ApiKeyLister`/
// `IdentityResolver` in this same domain package — not a signature change to
// any of them.

/**
 * Driven port (architecture rule 3) for revoking a tenant's API key. A
 * distinct, narrow door from `ApiKeyIssuer`/`ApiKeyLister`/`IdentityResolver`
 * (architecture rule 14).
 *
 * Idempotent by design: revoking an already-revoked (or unknown) key
 * succeeds silently rather than erroring (spec-accounts.md amendment 2,
 * mirroring architecture rule 12's "port mutations must be safe to retry").
 */
export interface ApiKeyRevoker {
  revoke(input: { tenantId: string; keyId: string }): Promise<void>;
}
