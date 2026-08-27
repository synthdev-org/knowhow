// Driven port (architecture rule 3) — a narrow write-only port, consumed
// only by `RegisterOAuthClient` (a distinct consumer from `OAuthResolver`,
// architecture rule 14). docs/plans/plan-oidc-machine-credentials.md
// Phase 1.
//
// `OAuthClientStore` (the resolve-time read port) deliberately does NOT
// gain `insert()` — that would widen a port PRD Decision 6 scopes as
// "consumed only by `OAuthResolver`" to also serve the management-plane
// write path, breaking the module's own established read/write port split
// (`ApiKeyStore` read vs. `ApiKeyIssuer` write). `PgOAuthClientStore`
// implements BOTH `OAuthClientStore` and `OAuthClientWriter` — one Postgres
// table, one plausible implementation, but two distinct consumer
// relationships (rule 14) — same "one class, two interfaces" shape as
// `JwksOAuthTokenVerifier`.

import type { RegisterOAuthClientInput } from "./oauth-client.js";
import type { RegisterOutcome } from "./oauth-client-registrar.js";

export interface OAuthClientWriter {
  /** Maps a `UNIQUE(issuer, client_id)` violation to `{ ok: false, reason: "conflict" }`. */
  insert(input: RegisterOAuthClientInput): Promise<RegisterOutcome>;
}
