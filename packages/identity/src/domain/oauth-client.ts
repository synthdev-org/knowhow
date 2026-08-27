// Plain DTOs shared by every oauth-client-*.ts port (architecture rule 10 —
// only plain data crosses a port). docs/plans/plan-oidc-machine-credentials.md
// Phase 1.

import { canonicalizeIssuer } from "@knowhow/net-guards";

import type { AccessLevel } from "./principal.js";

/**
 * Re-exported from `@knowhow/net-guards` (code-review finding: previously a
 * byte-for-byte duplicate of accounts/adapters/http/oidc-client-http.ts's
 * own copy — both now import the same implementation, see net-guards'
 * `issuer-canonicalize.ts` header comment for why a shared leaf package,
 * not one module importing the other, is the right boundary here).
 * Re-exported (not just imported) so every existing internal identity/
 * caller of `canonicalizeIssuer` from this domain file keeps working
 * unchanged.
 *
 * Trims ALL trailing slashes (mirrors `HttpOidcClient.discover()`'s own
 * `issuerUrl.pathname.replace(/\/+$/, "")` convention exactly, plan Phase 1)
 * and lowercases scheme + host, leaving path/query untouched — a
 * `plan-review` finding noted `UNIQUE(issuer, client_id)` and the
 * resolve-time lookup both do raw string equality with no normalization, so
 * `https://idp.example.com` and `https://idp.example.com/` could otherwise
 * register as two distinct rows for what a real IdP treats as one issuer.
 * Applied before every store lookup/write (`OAuthClientStore.
 * findByIssuerAndClientId`, `OAuthClientWriter.insert`) and at the JWKS
 * adapter's own discovery-fetch URL construction
 * (`JwksOAuthTokenVerifier.discover`/`.verify`) — real IdP-issued `iss`
 * claims are already canonical, so this only guards against admin-entered
 * cosmetic variation, not a security boundary on its own.
 */
export { canonicalizeIssuer };

export type OAuthClientStatus = "active" | "revoked";

/**
 * A registered machine-credential row (`identity.oauth_client`). Carries no
 * secret/token field — PRD Decision 2/9: knowhow never mints or stores an
 * OAuth client secret, and the registration proof token (below) is verified
 * once, in-request, then discarded, never persisted onto this shape.
 */
export interface OAuthClientRecord {
  id: string;
  tenantId: string;
  issuer: string;
  clientId: string;
  accessLevel: AccessLevel;
  status: OAuthClientStatus;
  createdAt: string;
  updatedAt: string;
  /**
   * Operational-visibility columns (plan Assumptions — a `plan-review`
   * finding, not a PRD Must-priority requirement; migration
   * `0004_oauth_client.sql`'s `last_verification_error`/
   * `last_verification_error_at`). OPTIONAL, not just nullable — only
   * `PgOAuthClientLister.list()` (the management-plane read `accounts/`'s
   * Phase 3 `ListAccountOAuthClients` wrapper surfaces to the admin UI)
   * actually populates these two fields, reading them straight from the
   * table under ordinary RLS. `PgOAuthClientStore.findByIssuerAndClientId`
   * (the resolve-time read, routed through the `SECURITY DEFINER`
   * `identity.resolve_oauth_client` function) deliberately does NOT — that
   * function's `RETURNS TABLE` stays minimal on purpose (its own header
   * comment: "no new anti-enumeration exposure" beyond what the plan's own
   * 3-column shape already returns), and `OAuthResolver` never reads these
   * two fields anyway. Left `undefined` (not `null`) wherever a caller
   * doesn't populate them, so every existing `OAuthClientRecord` literal
   * built before this field existed stays a valid, unchanged value — plain
   * optional `string`, not `string | null` (code-review finding: no
   * populating call site ever produces `null`, so that half of the union
   * was unreachable relative to this comment's own stated contract).
   */
  lastVerificationError?: string;
  lastVerificationErrorAt?: string;
}

/**
 * Plain DTO in for `OAuthClientRegistrar.register()`/`OAuthClientWriter.insert()`.
 * `proofToken` (PRD Decision 9) is the admin-submitted, currently-valid
 * access token proving control of the client — it crosses this one port
 * call and is never persisted, never part of `OAuthClientRecord`, and never
 * appears in any later read.
 */
export interface RegisterOAuthClientInput {
  tenantId: string;
  issuer: string;
  clientId: string;
  accessLevel: AccessLevel;
  proofToken: string;
}
