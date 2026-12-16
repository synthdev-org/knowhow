// docs/specs/spec-sso.md "Domain model" — driven port (architecture rule 3;
// accounts/app calls out through this, adapters/http provides the one real
// implementation). The spec's own snippet declares `buildAuthorizeUrl`/
// `exchangeCode`; plan-sso-delivery.md's "Assumptions" section adds a third
// method, `discover`, required by R4 ("ConfigureOidc/UpdateOidcConfig
// validate the issuer by fetching its discovery document before saving")
// but missing from the spec's own interface snippet — flagged there as "a
// spec-schema gap the plan fills mechanically, not a design choice."
//
/** The subset of the discovery document login start, token exchange and JWKS
 *  verification need. */
export interface OidcDiscoveryDocument {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  /** `token_endpoint_auth_methods_supported`, when the provider lists it. */
  tokenEndpointAuthMethods?: string[];
}

/** Feeds the `knowhow.accounts.sso.oidc_discovery.failures{reason}` counter
 *  (plan-sso-delivery.md Phase 2's Observability section) and the typed
 *  {@link OidcDiscoveryError} (accounts/domain/errors.ts) `ConfigureOidc`/
 *  `UpdateOidcConfig` throw on a discovery failure. */
export type OidcDiscoveryFailureReason =
  /** The issuer, or an authorize/token/JWKS endpoint its document names,
   *  failed the SSRF host-allowance check — non-`https`, or resolves to an
   *  RFC1918/loopback/link-local/multicast address in production. */
  | "disallowed_host"
  /** Network error, timeout, non-2xx status, or any 3xx redirect response
   *  (redirects are rejected outright, never followed — see
   *  `oidc-client-http.ts`'s header comment). */
  | "unreachable"
  /** A 2xx response whose body isn't valid JSON, or is missing one of the
   *  required discovery-document fields this phase needs. */
  | "invalid_response"
  /** The discovery document's `issuer` is not the configured issuer. */
  | "issuer_mismatch";

export type DiscoveryResult =
  | { ok: true; document: OidcDiscoveryDocument }
  | { ok: false; reason: OidcDiscoveryFailureReason };

export interface AuthorizeUrlInput {
  /** From {@link OidcDiscoveryDocument}; its own query string is kept. */
  authorizationEndpoint: string;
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
  /** Only needed when no identity matches `subject` yet (G3). */
  email?: string;
  /** False unless the provider says `true`. */
  emailVerified: boolean;
  /** Google Workspace's `hd` claim. */
  hostedDomain?: string;
}

export type TokenExchangeResult =
  | { ok: true; idToken: VerifiedIdToken }
  | { ok: false; reason: "idp_unavailable" | "invalid_grant" | "invalid_client" | "invalid_signature" | "nonce_mismatch" };

export interface OidcClient {
  /** R4 — validates the issuer by fetching `{issuer}/.well-known/
   *  openid-configuration`. Never throws; every failure mode maps to a
   *  typed {@link DiscoveryResult} (architecture rule 12). */
  discover(issuer: string): Promise<DiscoveryResult>;

  /** Pure, synchronous URL-builder over already-generated inputs — PKCE/
   *  state generation itself lives in `accounts/app/start-oidc-login.ts`
   *  (Phase 4), not here (plan-sso-delivery.md Assumptions). */
  buildAuthorizeUrl(input: AuthorizeUrlInput): string;

  /** Exchanges the code, then verifies the returned ID token's signature
   *  against the issuer's cached JWKS before returning claims — never
   *  returns an unverified claim set. */
  exchangeCode(input: TokenExchangeInput): Promise<TokenExchangeResult>;
}
