// Production `OidcClient` (architecture rule 3). Fetch-based, mirroring
// packages/licensing/src/adapters/http/http-license-check-client.ts's own
// AbortController-timeout + try/catch-collapses-to-typed-failure shape.
//
// Phase 4 (plan-sso-delivery.md) completes `buildAuthorizeUrl`/`exchangeCode`
// — the assumption's own "jose" library choice (already a monorepo
// dependency of packages/licensing) backs JWKS fetch/cache and ID-token
// signature verification.
//
// SSRF mitigation (plan-sso-delivery.md Assumptions): `isAllowedIssuerHost`
// is re-checked before every outbound call this class makes, never cached
// from a prior check — a validated-at-config-time host could point
// elsewhere by a later call. This includes the JWKS fetch: jose's
// `createRemoteJWKSet` is constructed with a `[customFetch]` (@knowhow/
// net-guards' shared `guardedJwksFetch` — code-review finding: previously a
// byte-for-byte duplicate of identity/adapters/http/jwks-oauth-token-
// verifier.ts's own copy; both now import the same implementation, see that
// package's `jwks-fetch-guard.ts` header comment) that calls
// `isAllowedIssuerHost` against the exact `jwks_uri` being requested —
// deliberately NOT left to the incidental invariant that `discover()`
// already checked that host, since a key refetch happens later. Every fetch passes
// `redirect: "manual"` and treats ANY 3xx response (or the
// `"opaqueredirect"` response type a cross-origin manual redirect surfaces
// as) as a hard failure rather than following it — real OIDC
// discovery/token/JWKS endpoints have no legitimate reason to redirect, so
// rejecting all redirects outright is strictly safe, not merely a
// mitigation (without this, a host-checked `token_endpoint`/
// `jwks_uri` could still respond with an HTTP 30x to an internal address and
// the host-allowance guard would be bypassed in a single request).
//
// Endpoints may sit on a different origin from the issuer (P5, spec-sso.md
// amendment): the document's `issuer` must equal the configured one and every
// endpoint passes the same host guard.

import { createRemoteJWKSet, customFetch, jwtVerify, type JWTVerifyGetKey } from "jose";

import { canonicalizeIssuer, capResponseBody, guardedJwksFetch } from "@knowhow/net-guards";
import { stripTrailingSlashes } from "@knowhow/text-utils";

import type { MetricCounter } from "../../domain/authentication-method.js";
import type {
  AuthorizeUrlInput,
  DiscoveryResult,
  OidcClient,
  OidcDiscoveryDocument,
  OidcDiscoveryFailureReason,
  TokenExchangeInput,
  TokenExchangeResult,
} from "../../domain/oidc-client.js";
import type { IsAllowedIssuerHost } from "./issuer-host-guard.js";

/** `jose` error codes that are about the token. Any other error from
 *  `jwtVerify` came from getting the keys. */
const TOKEN_ERROR_CAUSES: Record<string, TokenExchangeFailureCause> = {
  ERR_JWT_EXPIRED: "claim_invalid",
  ERR_JWT_CLAIM_VALIDATION_FAILED: "claim_invalid",
  ERR_JOSE_ALG_NOT_ALLOWED: "alg_not_allowed",
  ERR_JWS_SIGNATURE_VERIFICATION_FAILED: "signature",
  ERR_JWKS_NO_MATCHING_KEY: "signature",
  ERR_JWKS_MULTIPLE_MATCHING_KEYS: "signature",
  ERR_JWS_INVALID: "signature",
  ERR_JWT_INVALID: "signature",
};

/** `cause` label of `knowhow.accounts.sso.token_exchange.failures`. */
type TokenExchangeFailureCause =
  | "host_not_allowed"
  | "token_unreachable"
  | "token_http_status"
  | "token_bad_response"
  | "jwks_unavailable"
  | "claim_invalid"
  | "alg_not_allowed"
  | "signature";

const DISCOVERY_PATH = "/.well-known/openid-configuration";
/** Never HS256/none — closes the classic "HMAC-with-the-RSA-public-key"
 *  algorithm-confusion forgery by construction: jose simply refuses to
 *  select an HMAC verifier when the allowlist contains none. Mirrors
 *  identity/adapters/http/jwks-oauth-token-verifier.ts's identical
 *  allowlist (code-review finding: this file's own jwtVerify call
 *  originally carried no allowlist at all, unlike its "structurally
 *  identical" sibling — see this file's header comment). */
const ALGORITHM_ALLOWLIST = ["RS256", "ES256"];
/** Absorbs ordinary clock drift against a real IdP; unbounded tolerance is
 *  never acceptable, but jose's zero-tolerance default is needlessly
 *  brittle against normal NTP drift. Mirrors jwks-oauth-token-verifier.ts's
 *  identical constant. */
const CLOCK_TOLERANCE_SECONDS = 30;
// shortcut: oldest-first eviction, not LRU; raise it (or use an LRU) past this many active IdPs.
const MAX_CACHED_JWKS = 256;

/** Builds (or the test double returns) the `jose` key resolver `jwtVerify`
 *  consumes for a given JWKS URI. Injectable so unit tests can verify this
 *  class's OWN logic (token-endpoint call, error mapping, claims extraction)
 *  against a fake resolver with no real crypto/network; the integration test
 *  exercises the real `jose`-backed default (below) against a real local
 *  JWKS endpoint, including an actual key-rotation round trip. */
export type JwksFactory = (jwksUri: string) => JWTVerifyGetKey;

/** Production default — NOT a bare `createRemoteJWKSet(new URL(jwksUri))`;
 *  the host check is wired into every key fetch, not only `discover()`. */
function defaultJwksFactory(isAllowedIssuerHost: IsAllowedIssuerHost): JwksFactory {
  const guarded = guardedJwksFetch(isAllowedIssuerHost, "accounts");
  return (jwksUri) =>
    createRemoteJWKSet(new URL(jwksUri), { [customFetch]: async (url, options) => capResponseBody(await guarded(url, options)) });
}

export interface HttpOidcClientDeps {
  isAllowedIssuerHost: IsAllowedIssuerHost;
  /** Milliseconds before an outbound discovery/token/JWKS call is aborted
   *  (spec-sso.md NFR "Reliability" — "every call to the external IdP
   *  carries a bounded timeout (5s)"). */
  timeoutMs: number;
  metrics?: {
    /** `knowhow.accounts.sso.oidc_discovery.failures{reason}`
     *  (plan-sso-delivery.md Phase 2 Observability). Reuses domain/
     *  authentication-method.ts's `MetricCounter` (code-review finding:
     *  this file previously defined its own byte-identical
     *  `DiscoveryFailureCounter` shape — rule 3, adapters depend on
     *  domain-owned types, never the reverse, so the adapter reuses the
     *  domain's shape rather than domain importing the adapter's). */
    discoveryFailures?: MetricCounter;
    /** `knowhow.accounts.sso.token_exchange.failures{cause}`. */
    tokenExchangeFailures?: MetricCounter;
  };
  /** Defaults to a real `jose`-backed `createRemoteJWKSet` factory. */
  createJwks?: JwksFactory;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** RFC 6749 2.3.1: id and secret are form-encoded before base64. */
function basicAuthorization(clientId: string, clientSecret: string): string {
  const encode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
  return `Basic ${Buffer.from(`${encode(clientId)}:${encode(clientSecret)}`).toString("base64")}`;
}

export class HttpOidcClient implements OidcClient {
  /** One `jose` remote JWKS resolver per `jwks_uri`, reused across calls.
   *  `jose`'s own resolver refetches (bounded by its `cooldownDuration`) on a
   *  `kid` it doesn't recognize — this is where "one refetch on a
   *  signature-verification miss before failing" (spec-sso.md NFR "Security")
   *  comes from. Bounded: the tenant's IdP picks the URI, so it could name a
   *  new one (with a large key set) on every sign-in. */
  private readonly jwksCache = new Map<string, JWTVerifyGetKey>();

  constructor(private readonly deps: HttpOidcClientDeps) {}

  private jwksFor(jwksUri: string): JWTVerifyGetKey {
    let jwks = this.jwksCache.get(jwksUri);
    if (!jwks) {
      jwks = (this.deps.createJwks ?? defaultJwksFactory(this.deps.isAllowedIssuerHost))(jwksUri);
      this.jwksCache.set(jwksUri, jwks);
      if (this.jwksCache.size > MAX_CACHED_JWKS) {
        // Oldest first: a Map iterates in insertion order.
        this.jwksCache.delete(this.jwksCache.keys().next().value!);
      }
    }
    return jwks;
  }

  async discover(issuer: string): Promise<DiscoveryResult> {
    let issuerUrl: URL;
    try {
      issuerUrl = new URL(issuer);
    } catch {
      return this.fail("invalid_response", issuer);
    }

    if (!(await this.deps.isAllowedIssuerHost(issuerUrl))) {
      return this.fail("disallowed_host", issuer);
    }

    // Concatenated, not resolved against the origin: a path starting "//" would be read as another host.
    const discoveryUrl = new URL(issuerUrl.origin + stripTrailingSlashes(issuerUrl.pathname) + DISCOVERY_PATH);

    // Covers the body read too: every SSO login start waits on this call.
    const signal = AbortSignal.timeout(this.deps.timeoutMs);

    let response: Response;
    try {
      response = await fetch(discoveryUrl, { method: "GET", redirect: "manual", signal });
    } catch {
      // Network error, DNS failure, or timeout.
      return this.fail("unreachable", issuer);
    }

    // `redirect: "manual"` — Node's fetch (undici) surfaces a same- or
    // cross-origin redirect as either an opaque `"opaqueredirect"` response
    // type OR a literal 3xx status, depending on context; treat BOTH as a
    // hard failure, never follow (see this file's header comment).
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return this.fail("unreachable", issuer);
    }
    if (!response.ok) {
      return this.fail("unreachable", issuer);
    }

    let body: unknown;
    try {
      body = await capResponseBody(response).json();
    } catch {
      return this.fail("invalid_response", issuer);
    }

    if (!isRecord(body)) {
      return this.fail("invalid_response", issuer);
    }
    const tokenEndpoint = body.token_endpoint;
    const jwksUri = body.jwks_uri;
    const authorizationEndpoint = body.authorization_endpoint;
    const documentIssuer = body.issuer;
    if (
      !isNonEmptyString(tokenEndpoint) ||
      !isNonEmptyString(jwksUri) ||
      !isNonEmptyString(authorizationEndpoint) ||
      !isNonEmptyString(documentIssuer)
    ) {
      return this.fail("invalid_response", issuer);
    }

    if (canonicalizeIssuer(documentIssuer) !== canonicalizeIssuer(issuer)) {
      return this.fail("issuer_mismatch", issuer);
    }

    let endpoints: URL[];
    try {
      endpoints = [authorizationEndpoint, tokenEndpoint, jwksUri].map((endpoint) => new URL(endpoint));
    } catch {
      return this.fail("invalid_response", issuer);
    }
    for (const endpoint of endpoints) {
      if (!(await this.deps.isAllowedIssuerHost(endpoint))) {
        return this.fail("disallowed_host", issuer);
      }
    }

    const authMethods = body.token_endpoint_auth_methods_supported;
    const document: OidcDiscoveryDocument = {
      issuer: documentIssuer,
      authorizationEndpoint,
      tokenEndpoint,
      jwksUri,
      ...(Array.isArray(authMethods) ? { tokenEndpointAuthMethods: authMethods.filter(isNonEmptyString) } : {}),
    };
    return { ok: true, document };
  }

  /** Pure, synchronous — no I/O (`StartOidcLogin`, accounts/app, already
   *  discovered the endpoint and generated `state`/`pkceChallenge`). */
  buildAuthorizeUrl(input: AuthorizeUrlInput): string {
    const authorizeUrl = new URL(input.authorizationEndpoint);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", input.clientId);
    authorizeUrl.searchParams.set("redirect_uri", input.redirectUri);
    authorizeUrl.searchParams.set("scope", "openid email");
    authorizeUrl.searchParams.set("state", input.state);
    authorizeUrl.searchParams.set("nonce", input.nonce);
    authorizeUrl.searchParams.set("code_challenge", input.pkceChallenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    return authorizeUrl.toString();
  }

  async exchangeCode(input: TokenExchangeInput): Promise<TokenExchangeResult> {
    let issuerUrl: URL;
    try {
      issuerUrl = new URL(input.issuer);
    } catch {
      return this.failExchange("host_not_allowed", "idp_unavailable", input.issuer);
    }
    if (!(await this.deps.isAllowedIssuerHost(issuerUrl))) {
      return this.failExchange("host_not_allowed", "idp_unavailable", input.issuer);
    }

    // Re-fetched (never cached from a prior discover() call) — a
    // validated-at-config-time host could point elsewhere by login time
    // (this file's header comment / plan-sso-delivery.md Assumptions).
    const discovery = await this.discover(input.issuer);
    if (!discovery.ok) {
      return { ok: false, reason: "idp_unavailable" };
    }

    let tokenEndpointUrl: URL;
    try {
      tokenEndpointUrl = new URL(discovery.document.tokenEndpoint);
    } catch {
      return this.failExchange("host_not_allowed", "idp_unavailable", input.issuer);
    }
    // Re-run immediately before the call: the host-allowance predicate guards
    // every outbound request this class makes.
    if (!(await this.deps.isAllowedIssuerHost(tokenEndpointUrl))) {
      return this.failExchange("host_not_allowed", "idp_unavailable", input.issuer);
    }

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.authorizationCode,
      redirect_uri: input.redirectUri,
      code_verifier: input.pkceVerifier,
    });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    // `client_secret_basic` is the OIDC default when nothing is listed.
    if (discovery.document.tokenEndpointAuthMethods?.includes("client_secret_post")) {
      body.set("client_id", input.clientId);
      body.set("client_secret", input.clientSecret);
    } else {
      headers.authorization = basicAuthorization(input.clientId, input.clientSecret);
    }

    // Covers the body read too.
    const signal = AbortSignal.timeout(this.deps.timeoutMs);
    let response: Response;
    try {
      response = await fetch(tokenEndpointUrl, {
        method: "POST",
        redirect: "manual",
        headers,
        body: body.toString(),
        signal,
      });
    } catch {
      return this.failExchange("token_unreachable", "idp_unavailable", input.issuer);
    }

    // Redirects are rejected outright, never followed — see this file's
    // header comment.
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return this.failExchange("token_http_status", "idp_unavailable", input.issuer);
    }
    // A 400 from the token endpoint is the OIDC-conventional shape for a
    // rejected/consumed/expired authorization code (`invalid_grant`) — the
    // one case this adapter distinguishes from a generic IdP-unavailable
    // failure, since NFR "Reliability" calls out "no automatic retry of a
    // consumed authorization code" as a DIFFERENT failure class than an
    // outage.
    // 401, or a 400 naming `invalid_client` (RFC 6749 5.2), means the provider
    // refused the client id or secret, e.g. the secret expired.
    if (response.status === 401) {
      return { ok: false, reason: "invalid_client" };
    }
    if (response.status === 400) {
      const failure: unknown = await capResponseBody(response).json().catch(() => null);
      return { ok: false, reason: isRecord(failure) && failure.error === "invalid_client" ? "invalid_client" : "invalid_grant" };
    }
    if (!response.ok) {
      return this.failExchange("token_http_status", "idp_unavailable", input.issuer);
    }

    let tokenBody: unknown;
    try {
      tokenBody = await capResponseBody(response).json();
    } catch {
      // The timeout covers the body read, so a stalled body is not a bad one.
      return this.failExchange(signal.aborted ? "token_unreachable" : "token_bad_response", "idp_unavailable", input.issuer);
    }
    if (!isRecord(tokenBody) || !isNonEmptyString(tokenBody.id_token)) {
      return this.failExchange("token_bad_response", "idp_unavailable", input.issuer);
    }
    const idTokenJwt = tokenBody.id_token;

    // R9 — verify-then-read-claims: the signature check happens before any
    // claim is trusted. A missing `sub` or a wrong `iss` is treated the same
    // as a signature failure (R9's "never partially trusted"). The email
    // claims only matter when no identity matches, so they are not required
    // here (G3).
    try {
      const jwks = this.jwksFor(discovery.document.jwksUri);
      // No `issuer` option here (code-review finding — mirrors
      // identity/adapters/http/jwks-oauth-token-verifier.ts's identical
      // fix): jose's own issuer check does an EXACT string comparison
      // against the token's raw `iss` claim, with no normalization on
      // either side. Real IdPs (Auth0 among them) commonly issue tokens
      // whose `iss` carries a trailing slash the discovery document's
      // `issuer` field doesn't — that exact-match would reject every login
      // from such an IdP. The `iss` check instead runs manually, below,
      // with BOTH sides canonicalized through the same `canonicalizeIssuer`.
      const { payload } = await jwtVerify(idTokenJwt, jwks, {
        audience: input.clientId,
        algorithms: ALGORITHM_ALLOWLIST,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        // jose only validates exp/nbf when the claim is PRESENT — an
        // id_token that omits exp entirely would otherwise verify as valid
        // forever (code-review finding, mirrors jwks-oauth-token-verifier.ts's
        // identical fix).
        requiredClaims: ["exp"],
      });
      const { iss, sub, email, email_verified: emailVerified, hd } = payload;
      if (
        typeof iss !== "string" ||
        canonicalizeIssuer(iss) !== canonicalizeIssuer(discovery.document.issuer) ||
        typeof sub !== "string"
      ) {
        return this.failExchange("claim_invalid", "invalid_signature", input.issuer);
      }
      if (payload.nonce !== input.expectedNonce) {
        return { ok: false, reason: "nonce_mismatch" };
      }
      return {
        ok: true,
        idToken: {
          subject: sub,
          emailVerified: emailVerified === true,
          ...(typeof email === "string" ? { email } : {}),
          ...(typeof hd === "string" ? { hostedDomain: hd } : {}),
        },
      };
    } catch (error) {
      const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
      // jose uses one code for an unknown `crit` header and for a key it cannot use.
      const unknownCrit = code === "ERR_JOSE_NOT_SUPPORTED" && (error as Error).message.startsWith("Extension Header Parameter");
      return this.failExchange(unknownCrit ? "signature" : (TOKEN_ERROR_CAUSES[code] ?? "jwks_unavailable"), "invalid_signature", input.issuer);
    }
  }

  private failExchange(
    cause: TokenExchangeFailureCause,
    reason: "idp_unavailable" | "invalid_signature",
    issuer: string,
  ): TokenExchangeResult {
    this.deps.metrics?.tokenExchangeFailures?.add(1, { cause });
    // The counter has no issuer label; this line says which tenant's IdP.
    // eslint-disable-next-line no-console
    console.warn("accounts: OIDC token exchange failed", { issuer, cause });
    return { ok: false, reason };
  }

  private fail(reason: OidcDiscoveryFailureReason, issuer: string): DiscoveryResult {
    this.deps.metrics?.discoveryFailures?.add(1, { reason });
    // Same-instant human-readable audit trail (plan-sso-delivery.md Phase 2
    // Observability) — the counter above, not this line, is the real
    // dashboard/alert-level signal; this repo's production log path has no
    // dashboard wired to it.
    // eslint-disable-next-line no-console
    console.error("accounts: OIDC discovery failed", { issuer, reason });
    return { ok: false, reason };
  }
}
