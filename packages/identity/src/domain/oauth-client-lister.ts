// Driven port (architecture rule 3) for listing a tenant's OAuth client
// registrations. A distinct, narrow door from `OAuthClientRegistrar`/
// `OAuthResolver` (architecture rule 14) — mirrors `ApiKeyLister`.
// docs/plans/plan-oidc-machine-credentials.md Phase 1, PRD Decision 6.

import type { OAuthClientRecord } from "./oauth-client.js";

export interface OAuthClientLister {
  list(input: { tenantId: string }): Promise<OAuthClientRecord[]>;
}
