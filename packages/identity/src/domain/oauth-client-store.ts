// Driven port (architecture rule 3 — owned by domain, implemented by
// adapters/postgres). identity/app's OAuthResolver calls out through this,
// mirroring ApiKeyStore's shape. docs/plans/plan-oidc-machine-credentials.md
// Phase 1, PRD Decision 6.

import type { OAuthClientRecord } from "./oauth-client.js";

export interface OAuthClientStore {
  /**
   * Looks up a registration by the UNVERIFIED `(issuer, clientId)` pair
   * decoded from an incoming token (PRD Decision 5, step 3) — a miss, or a
   * row with `status !== "active"`, is the caller's (`OAuthResolver`)
   * signal to reject BEFORE any JWKS fetch is attempted. Returns `null` on
   * a miss. Only plain data crosses this port (rule 10).
   */
  findByIssuerAndClientId(issuer: string, clientId: string): Promise<OAuthClientRecord | null>;

  /**
   * Best-effort, resolve-path side effect consumed only by `OAuthResolver`'s
   * `verification_failed` branch — updates `last_verification_error`/
   * `last_verification_error_at` (the operational-visibility columns,
   * plan Assumptions) so a permanently-broken registered issuer isn't
   * invisible in the admin UI. Never awaited on the critical path; a
   * rejection here must never surface as a resolution failure.
   *
   * `tenantId` (from the same `OAuthClientRecord` the caller already looked
   * up) is required because `identity.oauth_client` carries `FORCE ROW
   * LEVEL SECURITY` — the underlying UPDATE must run with `app.tenant_id`
   * set via `SET LOCAL`, exactly like every other tenant-scoped write in
   * this module, or it fails outright on any connection actually subject to
   * that policy.
   */
  recordVerificationFailure(id: string, tenantId: string, error: string): Promise<void>;
}
