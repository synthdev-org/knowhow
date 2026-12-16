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
// already rejects a `jwks_uri` whose origin differs from the issuer's, since
// that invariant lives in a different method and would silently stop
// protecting this fetch if it were ever relaxed. Every fetch passes
// `redirect: "manual"` and treats ANY 3xx response (or the
// `"opaqueredirect"` response type a cross-origin manual redirect surfaces
// as) as a hard failure rather than following it — real OIDC
// discovery/token/JWKS endpoints have no legitimate reason to redirect, so
// rejecting all redirects outright is strictly safe, not merely a
// mitigation (without this, a same-origin-checked `token_endpoint`/
// `jwks_uri` could still respond with an HTTP 30x to an internal address and
// the host-allowance guard would be bypassed in a single request).
//
// `buildAuthorizeUrl` — a KNOWN, documented simplification: `AuthorizeUrlInput`
// (spec-sso.md's own port shape) carries only `issuer`, not a discovered
// `authorization_endpoint`, and this method must stay pure/synchronous (no
// I/O — PKCE/state generation and the discovery round trip both already
// happened by the time this is called, per plan-sso-delivery.md
// Assumptions). This class therefore assumes the RFC-conventional
// `{issuer}/authorize` path, the same "derive the path from the issuer
// origin" shape `DISCOVERY_PATH` below already uses. A real IdP whose
// `authorization_endpoint` doesn't follow that convention (many don't — e.g.
// Google's is `/o/oauth2/v2/auth`) would need this reworked to accept the
// discovered endpoint; exactly the kind of gap the plan's own real-IdP
// pre-ship validation gate exists to surface.

import { createRemoteJWKSet, customFetch, jwtVerify, type JWTVerifyGetKey } from "jose";

import { canonicalizeIssuer, guardedJwksFetch } from "@knowhow/net-guards";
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

const DISCOVERY_PATH = "/.well-known/openid-configuration";
const AUTHORIZE_PATH = "/authorize";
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

/** Builds (or the test double returns) the `jose` key resolver `jwtVerify`
 *  consumes for a given JWKS URI. Injectable so unit tests can verify this
 *  class's OWN logic (token-endpoint call, error mapping, claims extraction)
 *  against a fake resolver with no real crypto/network; the integration test
 *  exercises the real `jose`-backed default (below) against a real local
 *  JWKS endpoint, including an actual key-rotation round trip. */
export type JwksFactory = (jwksUri: string) => JWTVerifyGetKey;

/** Production default — NOT a bare `createRemoteJWKSet(new URL(jwksUri))`;
 *  see {@link guardedJwksFetch} above for why the host check must be wired in
 *  here rather than left to the same-origin invariant `discover()` already
 *  enforces. */
function defaultJwksFactory(isAllowedIssuerHost: IsAllowedIssuerHost): JwksFactory {
  return (jwksUri) => createRemoteJWKSet(new URL(jwksUri), { [customFetch]: guardedJwksFetch(isAllowedIssuerHost, "accounts") });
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

/** Scheme + host (+ explicit port, if any) — the same-origin comparison unit
 *  for the discovery-document endpoint check below. Deliberately narrower
 *  than `URL.origin`'s own definition is NOT needed here; `URL.origin`
 *  already gives exactly this. */
function origin(url: URL): string {
  return url.origin;
}

/** Strips every trailing "/" from `input` (e.g. "/a//" -> "/a"), so a
 *  well-known path can be appended onto `issuerUrl.pathname` without a
 *  doubled slash. Equivalent to `input.replace(/\/+$/, "")`, but a plain
 *  backward scan instead of a regex — SonarQube typescript:S8786 flags
 *  `/\/+$/` as having super-linear worst-case backtracking; this has none,
 *  by construction, and is O(n) regardless of input. */
export class HttpOidcClient implements OidcClient {
  /** One `jose` remote JWKS resolver per issuer's `jwks_uri`, reused across
   *  calls (spec-sso.md NFR "Scale" — "the JWKS cache carries at most one
   *  entry per tenant with an active OIDC configuration," `UNIQUE(tenant_id)`
   *  self-bounding it). `jose`'s own resolver refetches (bounded by its
   *  `cooldownDuration`) on a `kid` it doesn't recognize — this is where "one
   *  refetch on a signature-verification miss before failing" (spec-sso.md
   *  NFR "Security") structurally comes from; this class does not
   *  re-implement that retry logic itself. */
  private readonly jwksCache = new Map<string, JWTVerifyGetKey>();

  constructor(private readonly deps: HttpOidcClientDeps) {}

  private jwksFor(jwksUri: string): JWTVerifyGetKey {
    let jwks = this.jwksCache.get(jwksUri);
    if (!jwks) {
      jwks = (this.deps.createJwks ?? defaultJwksFactory(this.deps.isAllowedIssuerHost))(jwksUri);
      this.jwksCache.set(jwksUri, jwks);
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

    const discoveryUrl = new URL(stripTrailingSlashes(issuerUrl.pathname) + DISCOVERY_PATH, issuerUrl.origin);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.deps.timeoutMs);

    let response: Response;
    try {
      response = await fetch(discoveryUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
    } catch {
      // Network error, DNS failure, or AbortController firing on timeout.
      return this.fail("unreachable", issuer);
    } finally {
      clearTimeout(timer);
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
      body = await response.json();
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

    let tokenEndpointUrl: URL;
    let jwksUriUrl: URL;
    try {
      tokenEndpointUrl = new URL(tokenEndpoint);
      jwksUriUrl = new URL(jwksUri);
    } catch {
      return this.fail("invalid_response", issuer);
    }

    // Defense in depth against a compromised/malicious discovery response
    // redirecting subsequent calls elsewhere — see this file's header
    // comment and oidc-client.ts's OidcDiscoveryFailureReason doc comment.
    if (origin(tokenEndpointUrl) !== origin(issuerUrl) || origin(jwksUriUrl) !== origin(issuerUrl)) {
      return this.fail("endpoint_mismatch", issuer);
    }

    const document: OidcDiscoveryDocument = {
      issuer: documentIssuer,
      authorizationEndpoint,
      tokenEndpoint,
      jwksUri,
    };
    return { ok: true, document };
  }

  /** Pure, synchronous — no I/O (`StartOidcLogin`, accounts/app, already
   *  generated `state`/`pkceChallenge` before calling this). See this file's
   *  header comment for the `{issuer}/authorize` path assumption. */
  buildAuthorizeUrl(input: AuthorizeUrlInput): string {
    const issuerUrl = new URL(input.issuer);
    const authorizeUrl = new URL(stripTrailingSlashes(issuerUrl.pathname) + AUTHORIZE_PATH, issuerUrl.origin);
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
      return { ok: false, reason: "idp_unavailable" };
    }
    if (!(await this.deps.isAllowedIssuerHost(issuerUrl))) {
      return { ok: false, reason: "idp_unavailable" };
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
      return { ok: false, reason: "idp_unavailable" };
    }
    // Independently re-checked — discover() only validated the token
    // endpoint's ORIGIN matches the issuer's; the host-allowance predicate
    // itself is re-run before every outbound call this class makes.
    if (!(await this.deps.isAllowedIssuerHost(tokenEndpointUrl))) {
      return { ok: false, reason: "idp_unavailable" };
    }

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.authorizationCode,
      redirect_uri: input.redirectUri,
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code_verifier: input.pkceVerifier,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.deps.timeoutMs);
    let response: Response;
    try {
      response = await fetch(tokenEndpointUrl, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: controller.signal,
      });
    } catch {
      return { ok: false, reason: "idp_unavailable" };
    } finally {
      clearTimeout(timer);
    }

    // Redirects are rejected outright, never followed — see this file's
    // header comment.
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return { ok: false, reason: "idp_unavailable" };
    }
    // A 400 from the token endpoint is the OIDC-conventional shape for a
    // rejected/consumed/expired authorization code (`invalid_grant`) — the
    // one case this adapter distinguishes from a generic IdP-unavailable
    // failure, since NFR "Reliability" calls out "no automatic retry of a
    // consumed authorization code" as a DIFFERENT failure class than an
    // outage.
    if (response.status === 400) {
      return { ok: false, reason: "invalid_grant" };
    }
    if (!response.ok) {
      return { ok: false, reason: "idp_unavailable" };
    }

    let tokenBody: unknown;
    try {
      tokenBody = await response.json();
    } catch {
      return { ok: false, reason: "idp_unavailable" };
    }
    if (!isRecord(tokenBody) || !isNonEmptyString(tokenBody.id_token)) {
      return { ok: false, reason: "idp_unavailable" };
    }
    const idTokenJwt = tokenBody.id_token;

    // R9 — verify-then-read-claims: the signature check happens before any
    // claim is trusted. A malformed/incomplete claim set (missing
    // sub/email/email_verified) is treated the same as a signature failure
    // — it can't safely be trusted either way (R9's "never partially
    // trusted").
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
      const { iss, sub, email, email_verified: emailVerified } = payload;
      if (
        typeof iss !== "string" ||
        canonicalizeIssuer(iss) !== canonicalizeIssuer(discovery.document.issuer) ||
        typeof sub !== "string" ||
        typeof email !== "string" ||
        typeof emailVerified !== "boolean"
      ) {
        return { ok: false, reason: "invalid_signature" };
      }
      if (payload.nonce !== input.expectedNonce) {
        return { ok: false, reason: "nonce_mismatch" };
      }
      return { ok: true, idToken: { subject: sub, email, emailVerified } };
    } catch {
      return { ok: false, reason: "invalid_signature" };
    }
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
