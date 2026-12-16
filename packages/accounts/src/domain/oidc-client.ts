// docs/specs/spec-sso.md "Domain model" — driven port (architecture rule 3;
// accounts/app calls out through this, adapters/http provides the one real
// implementation). The spec's own snippet declares `buildAuthorizeUrl`/
// `exchangeCode`; plan-sso-delivery.md's "Assumptions" section adds a third
// method, `discover`, required by R4 ("ConfigureOidc/UpdateOidcConfig
// validate the issuer by fetching its discovery document before saving")
// but missing from the spec's own interface snippet — flagged there as "a
// spec-schema gap the plan fills mechanically, not a design choice."
//
// Phase 2 scope note: only `discover` has a real HTTP implementation in this
// phase (`adapters/http/oidc-client-http.ts`) — `buildAuthorizeUrl`/
// `exchangeCode` are declared here now (so the port's shape never changes
// once Phase 4 lands, per Design Principle 1) but throw
// "not implemented until Phase 4" from the one adapter class until then. No
// `accounts/app` use case in this phase depends on more than
// `Pick<OidcClient, "discover">` (architecture rule 14 — narrow consumption).

/** The subset of the discovery document this phase's same-origin check and a
 *  later phase's token exchange / JWKS verification need. */
export interface OidcDiscoveryDocument {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

/** Feeds the `knowhow.accounts.sso.oidc_discovery.failures{reason}` counter
 *  (plan-sso-delivery.md Phase 2's Observability section) and the typed
 *  {@link OidcDiscoveryError} (accounts/domain/errors.ts) `ConfigureOidc`/
 *  `UpdateOidcConfig` throw on a discovery failure. */
export type OidcDiscoveryFailureReason =
  /** The issuer (or a URL derived from it) failed the SSRF host-allowance
   *  check before any request was made — non-`https`, or resolves to an
   *  RFC1918/loopback/link-local/multicast address in production. */
  | "disallowed_host"
  /** Network error, timeout, non-2xx status, or any 3xx redirect response
   *  (redirects are rejected outright, never followed — see
   *  `oidc-client-http.ts`'s header comment). */
  | "unreachable"
  /** A 2xx response whose body isn't valid JSON, or is missing one of the
   *  required discovery-document fields this phase needs. */
  | "invalid_response"
  /** The discovery document's `token_endpoint`/`jwks_uri` are not
   *  same-origin (scheme + host) with the already-validated `issuer` —
   *  defense in depth against a compromised/malicious discovery response
   *  redirecting subsequent calls elsewhere. */
  | "endpoint_mismatch";

export type DiscoveryResult =
  | { ok: true; document: OidcDiscoveryDocument }
  | { ok: false; reason: OidcDiscoveryFailureReason };

export interface AuthorizeUrlInput {
  issuer: string;
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  pkceChallenge: string;
}

export interface TokenExchangeInput {
  issuer: string;
  clientId: string;
  /** Decrypted by the caller just before this call, never persisted in that
   *  form (spec-sso.md "Client secret handling"). */
  clientSecret: string;
  authorizationCode: string;
  redirectUri: string;
  pkceVerifier: string;
  /** The ID token's `nonce` claim must equal this exactly (D6). */
  expectedNonce: string;
}

export interface VerifiedIdToken {
  subject: string;
  email: string;
  emailVerified: boolean;
}

export type TokenExchangeResult =
  | { ok: true; idToken: VerifiedIdToken }
  | { ok: false; reason: "idp_unavailable" | "invalid_grant" | "invalid_signature" | "nonce_mismatch" };

export interface OidcClient {
  /** R4 — validates the issuer by fetching `{issuer}/.well-known/
   *  openid-configuration`. Never throws; every failure mode maps to a
   *  typed {@link DiscoveryResult} (architecture rule 12). */
  discover(issuer: string): Promise<DiscoveryResult>;

  /** Pure, synchronous URL-builder over already-generated inputs — PKCE/
   *  state generation itself lives in `accounts/app/start-oidc-login.ts`
   *  (Phase 4), not here (plan-sso-delivery.md Assumptions). Not implemented
   *  until Phase 4 — see this file's header comment. */
  buildAuthorizeUrl(input: AuthorizeUrlInput): string;

  /** Exchanges the code, then verifies the returned ID token's signature
   *  against the issuer's cached JWKS before returning claims — never
   *  returns an unverified claim set. Not implemented until Phase 4 — see
   *  this file's header comment. */
  exchangeCode(input: TokenExchangeInput): Promise<TokenExchangeResult>;
}
