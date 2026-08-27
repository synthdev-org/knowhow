// Driven port (architecture rule 3 — owned by domain, implemented by
// adapters/postgres). identity/app's WebhookTokenResolver calls out through
// this, mirroring ApiKeyStore exactly (spec-webhook-connector.md "Auth" —
// decision 1: "A new resolver, WebhookTokenResolver, implementing the same
// IdentityResolver port with the same skeleton (store lookup -> TenantResolver
// usability gate -> Principal)").
//
// Unlike ApiKeyRecord, there is no `accessLevel` column here — the spec's
// Principal.accessLevel for this credential is a fixed 'public' floor
// stamped by WebhookTokenResolver itself, never looked up from the store
// (spec-webhook-connector.md "Auth": "accessLevel is populated but never
// consumed... stamping the least-privilege floor is defense in depth, not a
// live authorization decision").

export type WebhookTokenStatus = "active" | "revoked";

/**
 * The row `identity.resolve_webhook_token`'s SECURITY DEFINER function
 * returns on a hit — only the matched principal fields, never the stored
 * hash itself (same "RLS vs. resolution-before-tenant-context" reasoning as
 * ApiKeyRecord). `status` is still surfaced here rather than filtered inside
 * the SQL function, because `WebhookTokenResolver` (not the store) owns the
 * "revoked -> unauthenticated" business rule (rule-testing: business logic
 * belongs at the cheapest testable layer, faked here without Postgres).
 */
export interface WebhookTokenRecord {
  tenantId: string;
  containerId: string;
  status: WebhookTokenStatus;
}

export interface WebhookTokenStore {
  /**
   * Looks up a webhook token by the hash of its presented token (never the
   * plaintext token — `identity.webhook_token.key_hash` never stores it
   * either). Returns `null` on a miss. Only plain data crosses this port
   * (rule 10).
   */
  findByTokenHash(tokenHash: Buffer): Promise<WebhookTokenRecord | null>;
}
