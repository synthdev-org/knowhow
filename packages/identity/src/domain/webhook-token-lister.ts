// Additive sibling port to WebhookTokenIssuer (spec-webhook-connector.md
// "Auth" — decision 1; "Token rotation" — decision 4: "the management
// lister surfaces them with `last_used_at` so stale ones are visible and
// prunable"). A NEW port, sibling to `WebhookTokenIssuer`/`IdentityResolver`
// in this same domain package — not a signature change to either.
//
// Exists so `accounts/app`'s `ListWebhookTokens` use case (Phase 3) can list
// a container's tokens through identity/'s own public surface, never raw SQL
// against another module's schema (rule-testing rule 8; architecture rule
// 11 — one data owner).

import type { WebhookTokenStatus } from "./webhook-token-store.js";

/**
 * Plain DTO out (architecture rule 10). Deliberately NEVER includes
 * `keyHash`/the raw token — the raw token is unrecoverable by design, same
 * as ApiKeySummary's own doc comment — this is a summary for a management
 * UI, not a credential.
 */
export interface WebhookTokenSummary {
  id: string;
  tenantId: string;
  containerId: string;
  status: WebhookTokenStatus;
  createdAt: string;
  lastUsedAt: string | null;
}

/**
 * Driven port (architecture rule 3) for listing a tenant's webhook tokens. A
 * distinct, narrow door from `WebhookTokenIssuer`/`IdentityResolver`
 * (architecture rule 14) — listing is a different consumer need even though
 * all three touch `identity.webhook_token`.
 */
export interface WebhookTokenLister {
  list(input: { tenantId: string }): Promise<WebhookTokenSummary[]>;
}
