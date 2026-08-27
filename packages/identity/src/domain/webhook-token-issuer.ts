// Additive sibling port to ApiKeyIssuer (spec-webhook-connector.md "Auth" —
// decision 1: "Three narrow management ports mirroring the API-key trio
// spec-accounts.md already uses: WebhookTokenIssuer / WebhookTokenLister /
// WebhookTokenRevoker"). A NEW port, sibling to `ApiKeyIssuer`/
// `IdentityResolver` in this same domain package — not a signature change to
// either (architecture rule 14 — built for its one real consumer, Phase 3's
// `accounts/app` wrappers, not a general credential-management interface per
// plan-deliver-webhook-connector.md's Phase 1a).
//
// Keyed on `containerId` rather than `accessLevel`/`subject` — a webhook
// token feeds exactly one `webhook_container` (another module's data;
// `container_id` is an application-level reference only, no FK — rule 11).

/** Plain DTO in (architecture rule 10). */
export interface IssueWebhookTokenInput {
  tenantId: string;
  containerId: string;
}

/**
 * Plain DTO out. `token` is the RAW, presentable credential — the ONLY place
 * it is ever visible; `identity.webhook_token.key_hash` stores only its hash
 * (`hashWebhookToken`), never the plaintext (mirrors IssuedApiKey exactly).
 */
export interface IssuedWebhookToken {
  id: string;
  token: string;
  tenantId: string;
  containerId: string;
}

/**
 * Driven port (architecture rule 3) for minting a new webhook token. A
 * distinct, narrow door from `IdentityResolver` (architecture rule 14) —
 * issuance and resolution are different consumer needs even though both
 * touch `identity.webhook_token`.
 */
export interface WebhookTokenIssuer {
  issue(input: IssueWebhookTokenInput): Promise<IssuedWebhookToken>;
}
