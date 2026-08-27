// Driven port (architecture rule 3) for registering a new OAuth client.
// Mirrors `ApiKeyIssuer`'s "distinct, narrow door from the resolver" shape
// (architecture rule 14). docs/plans/plan-oidc-machine-credentials.md
// Phase 1, PRD Decision 6/9.
//
// Implemented by the app-layer `RegisterOAuthClient` use case (NOT a
// Postgres adapter directly) — the actual discover-then-verify-then-persist
// orchestration lives in `app/register-oauth-client.ts`, mirroring
// `accounts/src/app/configure-oidc.ts`'s "validate via discovery, then
// persist" shape; `PgOAuthClientStore`'s `insert` (the `OAuthClientWriter`
// port) is reduced to pure persistence with no HTTP awareness at all.

import type { DiscoveryFailureReason } from "./oauth-issuer-discoverer.js";
import type { OAuthClientRecord, RegisterOAuthClientInput } from "./oauth-client.js";

export type RegisterOutcome =
  | { ok: true; record: OAuthClientRecord }
  | { ok: false; reason: DiscoveryFailureReason | "proof_token_invalid" | "conflict" };

export interface OAuthClientRegistrar {
  register(input: RegisterOAuthClientInput): Promise<RegisterOutcome>;
}
