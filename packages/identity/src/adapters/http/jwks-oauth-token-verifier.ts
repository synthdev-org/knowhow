// Implements BOTH OAuthTokenVerifier (resolve-time signature verification)
// and OAuthIssuerDiscoverer (registration-time discovery) — one class, two
// narrow domain-owned ports (architecture rule 14; the "one class, two
// interfaces" precedent this plan leans on is
// packages/enrichment/src/adapters/llm/enricher.ts's LlmEnricher).
// Structurally identical to, but a SEPARATE implementation from,
// accounts/adapters/http/oidc-client-http.ts's HttpOidcClient — identity/
// stays a dependency-free leaf (PRD Decision 1; plan Assumptions) and never
// imports @knowhow/accounts.
//
// SSRF mitigation: isAllowedHostInProduction (@knowhow/net-guards) is
// checked before every outbound fetch this class makes — discovery AND the
// JWKS fetch itself, wrapped a SECOND time via net-guards' shared
// guardedJwksFetch (code-review finding: previously a byte-for-byte
// duplicate of HttpOidcClient's own copy — both now import the same
// implementation from @knowhow/net-guards, see that file's header comment),
// never relying on the same-origin invariant discover() already enforces as
// the JWKS fetch's only protection. Every fetch uses redirect: "manual" and
// treats ANY 3xx/opaqueredirect as a hard failure — no legitimate
// discovery/JWKS endpoint has a reason to redirect.
//
// Cache-miss/rebuild path (plan-review finding, closed): verify() is the
// only method the hot resolve path reaches, and it never calls discover()
// directly — so on a process restart, or on any apps/server replica that
// never itself handled a given issuer's registration, the per-issuer
// memoized JWKS-client map starts empty. verify() therefore checks the map
// first and, on a miss, runs the EXACT SAME SSRF-guarded
// discovery-and-JWKS-client-construction path discover() uses (never a
// shortcut that skips the guard) before proceeding.

import { createRemoteJWKSet, customFetch, decodeJwt, jwtVerify, type JWTVerifyGetKey } from "jose";

import { canonicalizeIssuer, guardedJwksFetch, isAllowedHostInProduction, type IsAllowedHost } from "@knowhow/net-guards";
import { stripTrailingSlashes } from "@knowhow/text-utils";

import type { DiscoveryFailureReason, OAuthIssuerDiscoverer } from "../../domain/oauth-issuer-discoverer.js";
import type { OAuthTokenVerifier, VerifiedOAuthToken } from "../../domain/oauth-token-verifier.js";

const DISCOVERY_PATH = "/.well-known/openid-configuration";
/** jose's own cache-freshness window for a remote JWKS resolver — explicit,
 *  not left to jose's internal default, so a signing key an IdP has rotated
 *  out stays trusted for at most one cacheMaxAge window after rotation
 *  rather than indefinitely (plan-review finding, closed). */
const JWKS_CACHE_MAX_AGE_MS = 600_000;
/** NFR "Reliability" — every outbound discovery/JWKS call is bounded. */
const FETCH_TIMEOUT_MS = 5_000;
/** NFR "Reliability" — absorbs ordinary clock drift against a real IdP;
 *  unbounded tolerance is never acceptable, but jose's zero-tolerance
 *  default is needlessly brittle against normal NTP drift. */
const CLOCK_TOLERANCE_SECONDS = 30;
/** Never HS256/none — closes the classic "HMAC-with-the-RSA-public-key"
 *  algorithm-confusion forgery by construction: jose simply refuses to
 *  select an HMAC verifier when the allowlist contains none. */
const ALGORITHM_ALLOWLIST = ["RS256", "ES256"];
/** Caps jwksCache's growth (code-review finding: revoking a registration
 *  only flips the DB row's status — it never removes the corresponding
 *  cache entry — so an unbounded map grows for the process lifetime with
 *  any tenant free to register against arbitrarily many distinct issuers
 *  over time). LRU eviction (oldest-since-last-use first, via Map's own
 *  insertion-order iteration plus a delete+re-set "touch" on every cache
 *  hit in verify() — code-review finding: pure FIFO evicted a hot issuer
 *  registered early even while it was still in active use, purely because
 *  it was old, while genuinely cold issuers registered more recently
 *  survived) is sufficient: a cache MISS just re-runs the same
 *  SSRF-guarded discovery-and-JWKS-client-construction path a
 *  process-restart cold start already takes, never a correctness issue —
 *  this class's callers never rely on an entry surviving. */
const MAX_JWKS_CACHE_ENTRIES = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function origin(url: URL): string {
  return url.origin;
}

/** Equivalent to `path.replace(/\/+$/, "")` but without a regex — a linear
 *  character scan instead of a backtracking-capable pattern (SonarQube
 *  typescript:S8786: `\/+$/` is unanchored at the start, so a backtracking
 *  engine retries the pattern at every position, which is quadratic on
 *  pathological input like a long run of slashes not immediately followed by
 *  the string end). Strips every trailing "/" (zero or more), same as the
 *  regex it replaces. */
interface JwksCacheEntry {
  jwksUri: string;
  keyGetter: JWTVerifyGetKey;
}

export interface JwksOAuthTokenVerifierDeps {
  /** The SSRF host-allowance predicate, re-checked before every outbound
   *  call (discovery AND the JWKS fetch itself). Defaults to the real
   *  production guard (`isAllowedHostInProduction`, `@knowhow/net-guards`)
   *  — injectable so integration tests can run against a real local
   *  (loopback-bound) test HTTP server with a permissive predicate, the
   *  same test-vs-production adapter construction split
   *  `accounts/adapters/http/oidc-client-http.ts` already uses. */
  isAllowedHost?: IsAllowedHost;
  /** Overridable for tests only — defaults to a real jose createRemoteJWKSet
   *  wrapped with guardedJwksFetch. */
  createJwks?: (jwksUri: string) => JWTVerifyGetKey;
  /** Overridable for tests only — defaults to the real global fetch. */
  fetchImpl?: typeof fetch;
}

export class JwksOAuthTokenVerifier implements OAuthTokenVerifier, OAuthIssuerDiscoverer {
  /** One jose remote JWKS resolver per (canonicalized) issuer, reused across
   *  calls for the process lifetime — memory footprint scales with issuer
   *  count, not token/request volume (NFR "Scale"), bounded at
   *  MAX_JWKS_CACHE_ENTRIES via FIFO eviction (see that constant's own
   *  comment). */
  private readonly jwksCache = new Map<string, JwksCacheEntry>();

  /** De-dupes concurrent cache-miss discoveries for the same canonical
   *  issuer (code-review finding: without this, a burst of concurrent
   *  requests for a not-yet-cached issuer — cold cache, post-eviction, or
   *  post-restart — each independently ran a full discovery+JWKS fetch
   *  against the same IdP instead of sharing one). Keyed by canonical
   *  issuer, not raw issuer, to match jwksCache's own key; entries are
   *  removed as soon as their discovery settles, success or failure, so a
   *  later miss always starts a fresh attempt rather than reusing a stale
   *  result. */
  private readonly inFlightDiscoveries = new Map<
    string,
    Promise<{ ok: true; entry: JwksCacheEntry } | { ok: false; reason: DiscoveryFailureReason }>
  >();

  constructor(private readonly deps: JwksOAuthTokenVerifierDeps = {}) {}

  private get isAllowedHost(): IsAllowedHost {
    return this.deps.isAllowedHost ?? isAllowedHostInProduction;
  }

  private buildJwksClient(jwksUri: string): JWTVerifyGetKey {
    if (this.deps.createJwks) {
      return this.deps.createJwks(jwksUri);
    }
    return createRemoteJWKSet(new URL(jwksUri), {
      // fetchImpl threaded through (code-review finding — see
      // guardedJwksFetch's own doc comment): without this, a test/caller
      // relying on deps.fetchImpl to fully sandbox network access would
      // still have the actual JWKS-key fetch hit the real network.
      [customFetch]: guardedJwksFetch(this.isAllowedHost, "identity", this.deps.fetchImpl ?? fetch),
      cacheMaxAge: JWKS_CACHE_MAX_AGE_MS,
      // Explicit, not left to jose's own internal default (which happens to
      // also be 5000ms today) — plan-audit finding: this bound should be
      // pinned the same way cacheMaxAge is, immediately above, rather than
      // drifting silently if jose's default ever changes.
      timeoutDuration: FETCH_TIMEOUT_MS,
    });
  }

  /** Runs the full SSRF-guarded discovery fetch and, on success, builds and
   *  memoizes a JWKS client for `canonicalIssuer` — the one mechanism both
   *  discover() and verify()'s cache-miss path share, so neither can ever
   *  skip the guard. */
  private async discoverAndCache(
    issuer: string,
  ): Promise<{ ok: true; entry: JwksCacheEntry } | { ok: false; reason: DiscoveryFailureReason }> {
    const canonicalIssuer = canonicalizeIssuer(issuer);

    let issuerUrl: URL;
    try {
      issuerUrl = new URL(canonicalIssuer);
    } catch {
      return { ok: false, reason: "malformed_document" };
    }

    if (!(await this.isAllowedHost(issuerUrl))) {
      return { ok: false, reason: "host_not_allowed" };
    }

    // Concatenated, not resolved against the origin: a path starting "//" would be read as another host.
    const discoveryUrl = new URL(issuerUrl.origin + stripTrailingSlashes(issuerUrl.pathname) + DISCOVERY_PATH);
    const fetchImpl = this.deps.fetchImpl ?? fetch;

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, FETCH_TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetchImpl(discoveryUrl, { method: "GET", redirect: "manual", signal: controller.signal });
    } catch {
      // Network error, DNS failure, or the AbortController firing on timeout.
      return { ok: false, reason: "unreachable" };
    } finally {
      clearTimeout(timer);
    }

    // redirect: "manual" surfaces a redirect as either an opaque
    // "opaqueredirect" response type or a literal 3xx status, depending on
    // context — treat BOTH as a hard failure, never follow (this file's
    // header comment).
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return { ok: false, reason: "unreachable" };
    }
    if (!response.ok) {
      return { ok: false, reason: "unreachable" };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { ok: false, reason: "malformed_document" };
    }
    if (!isRecord(body)) {
      return { ok: false, reason: "malformed_document" };
    }

    const jwksUri = body.jwks_uri;
    const documentIssuer = body.issuer;
    if (!isNonEmptyString(jwksUri) || !isNonEmptyString(documentIssuer)) {
      return { ok: false, reason: "malformed_document" };
    }

    let jwksUriUrl: URL;
    try {
      jwksUriUrl = new URL(jwksUri);
    } catch {
      return { ok: false, reason: "malformed_document" };
    }

    // Defense in depth against a compromised/malicious discovery response
    // redirecting subsequent JWKS fetches elsewhere.
    if (origin(jwksUriUrl) !== origin(issuerUrl)) {
      return { ok: false, reason: "malformed_document" };
    }

    // RFC 8414 conformance (code-review finding): the discovery document's
    // OWN `issuer` field must match the issuer identifier that was used to
    // construct the request, canonicalized the same way `verify()`'s later
    // `iss`-claim comparison already is — closes the gap where a same-origin
    // `jwks_uri` alone was treated as sufficient. `verify()` still pins its
    // final `iss`-claim check to the registered issuer, never to this field,
    // so this is defense in depth, not the only thing standing between a
    // forged document and an accepted token.
    if (canonicalizeIssuer(documentIssuer) !== canonicalIssuer) {
      return { ok: false, reason: "malformed_document" };
    }

    const entry: JwksCacheEntry = { jwksUri, keyGetter: this.buildJwksClient(jwksUri) };
    this.jwksCache.set(canonicalIssuer, entry);
    if (this.jwksCache.size > MAX_JWKS_CACHE_ENTRIES) {
      // Map iterates in insertion order — the first key is the oldest.
      const oldestIssuer = this.jwksCache.keys().next().value;
      if (oldestIssuer !== undefined) {
        this.jwksCache.delete(oldestIssuer);
      }
    }
    return { ok: true, entry };
  }

  async discover(issuer: string): Promise<{ ok: true } | { ok: false; reason: DiscoveryFailureReason }> {
    const result = await this.discoverAndCache(issuer);
    if (!result.ok) {
      return result;
    }
    return { ok: true };
  }

  decodeUnverified(token: string): { iss: string; clientId: string } | null {
    let claims: Record<string, unknown>;
    try {
      claims = decodeJwt(token);
    } catch {
      // Doesn't even parse as a JWT.
      return null;
    }

    const iss = claims.iss;
    if (!isNonEmptyString(iss)) {
      return null;
    }

    // aud is deliberately NOT trusted as a fallback when it's an array — a
    // shared resource-audience list, not a per-client identifier (see this
    // port's own doc comment).
    const azp = claims.azp;
    const aud = claims.aud;
    let clientId: string | undefined;
    if (typeof azp === "string") {
      clientId = azp;
    } else if (typeof aud === "string") {
      clientId = aud;
    } else {
      clientId = undefined;
    }
    if (clientId === undefined) {
      return null;
    }

    return { iss, clientId };
  }

  async verify(token: string, issuer: string, clientId: string): Promise<VerifiedOAuthToken | null> {
    const canonicalIssuer = canonicalizeIssuer(issuer);

    let entry = this.jwksCache.get(canonicalIssuer);
    if (entry) {
      // LRU touch: delete+re-set moves this entry to the end of Map's
      // insertion-order iteration, i.e. "most recently used" — see
      // MAX_JWKS_CACHE_ENTRIES's own comment.
      this.jwksCache.delete(canonicalIssuer);
      this.jwksCache.set(canonicalIssuer, entry);
    } else {
      let discovery = this.inFlightDiscoveries.get(canonicalIssuer);
      if (!discovery) {
        discovery = this.discoverAndCache(issuer);
        this.inFlightDiscoveries.set(canonicalIssuer, discovery);
        void discovery.finally(() => {
          this.inFlightDiscoveries.delete(canonicalIssuer);
        });
      }
      const discovered = await discovery;
      if (!discovered.ok) {
        return null;
      }
      entry = discovered.entry;
    }

    let payload: Record<string, unknown>;
    try {
      const result = await jwtVerify(token, entry.keyGetter, {
        // No `issuer` option here (code-review finding): jose's own issuer
        // check does an EXACT string comparison against the token's raw
        // `iss` claim, with no normalization on either side. Real IdPs
        // (Auth0 among them) commonly issue tokens whose `iss` carries a
        // trailing slash — since `canonicalIssuer` above has already
        // stripped it, that exact-match would fail permanently for such an
        // IdP. The `iss` check instead runs manually, below, with BOTH
        // sides canonicalized through the same `canonicalizeIssuer`.
        algorithms: ALGORITHM_ALLOWLIST,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        // jose only validates exp/nbf when the claim is PRESENT — a token
        // that omits exp entirely would otherwise verify as valid forever
        // (code-review finding).
        requiredClaims: ["exp"],
      });
      payload = result.payload;
    } catch {
      // Signature or exp/nbf outside the clock-tolerance window, or
      // algorithm not in the allowlist — all map to null uniformly, never a
      // throw (port contract).
      return null;
    }

    const iss = payload.iss;
    if (!isNonEmptyString(iss) || canonicalizeIssuer(iss) !== canonicalIssuer) {
      return null;
    }

    // Manual clientId matching runs AFTER jwtVerify succeeds, not via
    // jwtVerify's own `audience` option (which only ever compares against
    // aud) — azp is authoritative when present, even when it FAILS to
    // match: the code never falls back to checking aud just because azp is
    // present-but-wrong, only azp's absence triggers the aud fallback.
    // Presence is `!== undefined`, not `typeof === "string"` (code-review
    // finding): a present-but-non-string azp must be rejected outright, not
    // silently fall through to the weaker aud check.
    const azp = payload.azp;
    const aud = payload.aud;
    const clientIdMatches = azp !== undefined ? typeof azp === "string" && azp === clientId : typeof aud === "string" && aud === clientId;
    if (!clientIdMatches) {
      return null;
    }

    const sub = payload.sub;
    if (!isNonEmptyString(sub)) {
      return null;
    }

    return { subject: sub };
  }
}
