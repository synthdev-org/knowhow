// Driven port (architecture rule 3) for revoking a tenant's OAuth client
// registration. A distinct, narrow door from `OAuthClientRegistrar`/
// `OAuthClientLister`/`OAuthResolver` (architecture rule 14). Mirrors
// `ApiKeyRevoker`. docs/plans/plan-oidc-machine-credentials.md Phase 1,
// PRD Decision 6.
//
// Idempotent by design: revoking an already-revoked (or unknown) row
// succeeds silently rather than erroring (mirrors architecture rule 12's
// "port mutations must be safe to retry").

export interface OAuthClientRevoker {
  revoke(input: { tenantId: string; id: string }): Promise<void>;
}
