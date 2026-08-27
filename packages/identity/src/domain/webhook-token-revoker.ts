// Additive sibling port to WebhookTokenIssuer/WebhookTokenLister
// (spec-webhook-connector.md "Token rotation" — decision 4: "revoke the old
// token once `last_used_at` on the old row goes quiet"). A NEW port, sibling
// to `WebhookTokenIssuer`/`WebhookTokenLister`/`IdentityResolver` in this
// same domain package — not a signature change to any of them.
//
// Idempotent by design: revoking an already-revoked (or unknown) token
// succeeds silently rather than erroring (mirrors ApiKeyRevoker exactly,
// architecture rule 12's "port mutations must be safe to retry").
export interface WebhookTokenRevoker {
  revoke(input: { tenantId: string; tokenId: string }): Promise<void>;
}
