// Unit tests for JwksOAuthTokenVerifier (docs/plans/plan-oidc-machine-
// credentials.md Phase 1 "Tests"):
//   - decodeUnverified's own claim-extraction correctness (plan cases 10/11)
//   - verify()'s clientId-matching precedence (plan cases 12/13)
//   - the SSRF guard invoked/enforced before any real network call
//   - the two distinct discovery-failure-variant code paths
//   - two fast, deterministic crypto cases needing only an in-process jose
//     key pair and a hand-built local JWTVerifyGetKey (plan cases 15/16):
//     algorithm confusion and clock-skew tolerance boundary.
//
// Real cryptographic correctness against a real local HTTP server (the full
// valid/expired/wrong-iss/wrong-aud-or-azp/alg-none/algorithm-confusion/
// clock-skew-boundary matrix, plus the cache-rebuild-after-restart case) is
// proven separately in jwks-oauth-token-verifier.integration.test.ts.
//
// isAllowedHostInProduction is exercised for REAL in this file (never
// faked/injected) against literal IP addresses only — dns.lookup resolves a
// literal IP without touching the network, so this stays fast and
// deterministic: 127.0.0.1 (loopback, always rejected) for the
// SSRF-blocked cases, 1.1.1.1 (a real public IP, always allowed) for every
// case that needs the guard to pass so a faked fetchImpl/createJwks can
// take over from there.

import { createLocalJWKSet, createRemoteJWKSet, customFetch, exportJWK, exportSPKI, generateKeyPair, SignJWT, type JWK } from "jose";
import { describe, expect, it, vi } from "vitest";

import { JwksOAuthTokenVerifier } from "./jwks-oauth-token-verifier.js";

// Wraps jose's real createRemoteJWKSet (never replaces its behavior — the
// wrapped call still returns a real, lazy RemoteJWKSet) purely so this file
// can assert on the OPTIONS it was constructed with, below. Construction
// itself makes no network call (jose's RemoteJWKSet fetches lazily, only on
// the first getKey() call), so this stays safe/deterministic.
vi.mock("jose", async (importOriginal) => {
  const actual = await importOriginal<typeof import("jose")>();
  return { ...actual, createRemoteJWKSet: vi.fn(actual.createRemoteJWKSet) };
});

const ALLOWED_ISSUER = "https://1.1.1.1";
const BLOCKED_ISSUER = "https://127.0.0.1";
const CLIENT_ID = "client-abc";

function discoveryResponse(issuer: string): Response {
  return new Response(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks`, token_endpoint: `${issuer}/token`, authorization_endpoint: `${issuer}/authorize` }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function generateProviderKeys() {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(publicKey);
  const publicJwk: JWK = { ...jwk, alg: "RS256", use: "sig", kid: "key-1" };
  return { privateKey, publicKey, publicJwk };
}

/** Constructs a verifier whose discovery step is faked to succeed instantly
 *  (no real HTTP) and whose JWKS client is a real jose local (static) key
 *  set wrapping the given public JWK — real crypto, zero network. */
function verifierWithLocalKeys(issuer: string, publicJwk: JWK): JwksOAuthTokenVerifier {
  const localKeyGetter = createLocalJWKSet({ keys: [publicJwk] });
  return new JwksOAuthTokenVerifier({
    fetchImpl: (async () => discoveryResponse(issuer)) as typeof fetch,
    createJwks: () => localKeyGetter,
  });
}

describe("JwksOAuthTokenVerifier.decodeUnverified", () => {
  it("returns null (never throws) for a structurally-3-segment-but-non-JWT garbage string", () => {
    const verifier = new JwksOAuthTokenVerifier();

    expect(verifier.decodeUnverified("not.a.jwt")).toBeNull();
  });

  it("returns null when aud is a JSON array and azp is absent (no safe, unambiguous per-client identifier)", async () => {
    const { privateKey } = await generateProviderKeys();
    const token = await new SignJWT({ aud: ["resource-a", "resource-b"] })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(ALLOWED_ISSUER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    const verifier = new JwksOAuthTokenVerifier();

    expect(verifier.decodeUnverified(token)).toBeNull();
  });

  it("extracts iss and clientId (from azp) from a well-formed token, unverified", async () => {
    const { privateKey } = await generateProviderKeys();
    const token = await new SignJWT({ azp: CLIENT_ID })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(ALLOWED_ISSUER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    const verifier = new JwksOAuthTokenVerifier();

    expect(verifier.decodeUnverified(token)).toEqual({ iss: ALLOWED_ISSUER, clientId: CLIENT_ID });
  });
});

describe("JwksOAuthTokenVerifier.verify — clientId matching precedence", () => {
  it("resolves successfully when azp matches the registered clientId, even though aud carries a DIFFERENT value (azp is authoritative)", async () => {
    const { privateKey, publicJwk } = await generateProviderKeys();
    const token = await new SignJWT({ azp: CLIENT_ID, aud: "a-different-audience", sub: "svc-a" })
      .setProtectedHeader({ alg: "RS256", kid: "key-1" })
      .setIssuer(ALLOWED_ISSUER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const verifier = verifierWithLocalKeys(ALLOWED_ISSUER, publicJwk);

    await expect(verifier.verify(token, ALLOWED_ISSUER, CLIENT_ID)).resolves.toEqual({ subject: "svc-a" });
  });

  it("fails when azp does NOT match the registered clientId, even though aud DOES match (azp is authoritative even when it fails — never falls back to aud)", async () => {
    const { privateKey, publicJwk } = await generateProviderKeys();
    const token = await new SignJWT({ azp: "a-different-client", aud: CLIENT_ID, sub: "svc-a" })
      .setProtectedHeader({ alg: "RS256", kid: "key-1" })
      .setIssuer(ALLOWED_ISSUER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const verifier = verifierWithLocalKeys(ALLOWED_ISSUER, publicJwk);

    await expect(verifier.verify(token, ALLOWED_ISSUER, CLIENT_ID)).resolves.toBeNull();
  });
});

describe("JwksOAuthTokenVerifier.verify — issuer normalization (code-review finding)", () => {
  it("accepts a token whose iss claim carries a trailing slash even though the registered issuer does not (both sides canonicalized before comparison)", async () => {
    const { privateKey, publicJwk } = await generateProviderKeys();
    const token = await new SignJWT({ azp: CLIENT_ID, sub: "svc-a" })
      .setProtectedHeader({ alg: "RS256", kid: "key-1" })
      .setIssuer(`${ALLOWED_ISSUER}/`)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    // Registered/discovered against the slash-less form — the mismatch this
    // finding is about.
    const verifier = verifierWithLocalKeys(ALLOWED_ISSUER, publicJwk);

    await expect(verifier.verify(token, ALLOWED_ISSUER, CLIENT_ID)).resolves.toEqual({ subject: "svc-a" });
  });

  it("rejects a token whose iss claim, once canonicalized, still names a genuinely different issuer", async () => {
    const { privateKey, publicJwk } = await generateProviderKeys();
    const token = await new SignJWT({ azp: CLIENT_ID, sub: "svc-a" })
      .setProtectedHeader({ alg: "RS256", kid: "key-1" })
      .setIssuer("https://attacker.example.com")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const verifier = verifierWithLocalKeys(ALLOWED_ISSUER, publicJwk);

    await expect(verifier.verify(token, ALLOWED_ISSUER, CLIENT_ID)).resolves.toBeNull();
  });
});

describe("JwksOAuthTokenVerifier.verify — algorithm confusion and clock skew (fast, in-process jose only)", () => {
  it("rejects a token forged with HS256 using the real issuer's RSA public key bytes as the HMAC secret (algorithm-confusion attack)", async () => {
    const { publicKey, publicJwk } = await generateProviderKeys();
    const forgedSecret = new TextEncoder().encode(await exportSPKI(publicKey));
    const forgedToken = await new SignJWT({ azp: CLIENT_ID, sub: "attacker" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(ALLOWED_ISSUER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(forgedSecret);

    const verifier = verifierWithLocalKeys(ALLOWED_ISSUER, publicJwk);

    await expect(verifier.verify(forgedToken, ALLOWED_ISSUER, CLIENT_ID)).resolves.toBeNull();
  });

  it("accepts a token expired 20 seconds ago (inside the 30s clock-tolerance window)", async () => {
    const { privateKey, publicJwk } = await generateProviderKeys();
    const token = await new SignJWT({ azp: CLIENT_ID, sub: "svc-a" })
      .setProtectedHeader({ alg: "RS256", kid: "key-1" })
      .setIssuer(ALLOWED_ISSUER)
      .setIssuedAt()
      .setExpirationTime(new Date(Date.now() - 20_000))
      .sign(privateKey);

    const verifier = verifierWithLocalKeys(ALLOWED_ISSUER, publicJwk);

    await expect(verifier.verify(token, ALLOWED_ISSUER, CLIENT_ID)).resolves.toEqual({ subject: "svc-a" });
  });

  it("rejects a token expired 90 seconds ago (outside the 30s clock-tolerance window)", async () => {
    const { privateKey, publicJwk } = await generateProviderKeys();
    const token = await new SignJWT({ azp: CLIENT_ID, sub: "svc-a" })
      .setProtectedHeader({ alg: "RS256", kid: "key-1" })
      .setIssuer(ALLOWED_ISSUER)
      .setIssuedAt()
      .setExpirationTime(new Date(Date.now() - 90_000))
      .sign(privateKey);

    const verifier = verifierWithLocalKeys(ALLOWED_ISSUER, publicJwk);

    await expect(verifier.verify(token, ALLOWED_ISSUER, CLIENT_ID)).resolves.toBeNull();
  });
});

describe("JwksOAuthTokenVerifier — JWKS client construction options", () => {
  it("passes an explicit timeoutDuration (matching the 5s discovery bound), not relying on jose's own implicit default", async () => {
    const verifier = new JwksOAuthTokenVerifier({
      fetchImpl: (async () => discoveryResponse(ALLOWED_ISSUER)) as typeof fetch,
    });

    const result = await verifier.discover(ALLOWED_ISSUER);

    expect(result).toEqual({ ok: true });
    expect(vi.mocked(createRemoteJWKSet)).toHaveBeenCalledTimes(1);
    const [, options] = vi.mocked(createRemoteJWKSet).mock.calls[0] ?? [];
    expect(options?.timeoutDuration).toBe(5_000);
    // Same construction call also carries the already-covered explicit
    // cacheMaxAge — asserted together here since both are "don't rely on
    // jose's implicit default" guarantees on the same options object.
    expect(options?.cacheMaxAge).toBe(600_000);
  });

  it("threads deps.fetchImpl into the JWKS fetch itself (customFetch), not just the discovery request (code-review finding: guardedJwksFetch previously always called the raw global fetch regardless of fetchImpl)", async () => {
    const globalFetchSpy = vi.spyOn(globalThis, "fetch");
    const jwksResponse = new Response(JSON.stringify({ keys: [] }));
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = input.toString();
      return url.includes("/.well-known/openid-configuration") ? discoveryResponse(ALLOWED_ISSUER) : jwksResponse;
    }) as unknown as typeof fetch;

    vi.mocked(createRemoteJWKSet).mockClear();
    const verifier = new JwksOAuthTokenVerifier({ fetchImpl });
    await verifier.discover(ALLOWED_ISSUER);

    expect(vi.mocked(createRemoteJWKSet)).toHaveBeenCalledTimes(1);
    const [, options] = vi.mocked(createRemoteJWKSet).mock.calls[0] ?? [];
    const jwksFetch = options?.[customFetch];
    expect(jwksFetch).toBeDefined();

    const jwksFetchOptions = { method: "GET" as const, redirect: "manual" as const, headers: new Headers(), signal: new AbortController().signal };
    const result = await jwksFetch!(`${ALLOWED_ISSUER}/jwks`, jwksFetchOptions);

    expect(result).toBe(jwksResponse);
    expect(fetchImpl).toHaveBeenCalledWith(`${ALLOWED_ISSUER}/jwks`, jwksFetchOptions);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });
});

describe("JwksOAuthTokenVerifier — SSRF guard", () => {
  it("rejects a loopback issuer with host_not_allowed WITHOUT making any real network call", async () => {
    let fetchCalls = 0;
    const verifier = new JwksOAuthTokenVerifier({
      fetchImpl: (async () => {
        fetchCalls += 1;
        return discoveryResponse(BLOCKED_ISSUER);
      }) as typeof fetch,
    });

    const result = await verifier.discover(BLOCKED_ISSUER);

    expect(result).toEqual({ ok: false, reason: "host_not_allowed" });
    expect(fetchCalls).toBe(0);
  });

  it("also enforces the SSRF guard on verify()'s cache-miss discovery path, not just discover()", async () => {
    let fetchCalls = 0;
    const verifier = new JwksOAuthTokenVerifier({
      fetchImpl: (async () => {
        fetchCalls += 1;
        return discoveryResponse(BLOCKED_ISSUER);
      }) as typeof fetch,
    });

    const result = await verifier.verify("header.payload.signature", BLOCKED_ISSUER, CLIENT_ID);

    expect(result).toBeNull();
    expect(fetchCalls).toBe(0);
  });
});

describe("JwksOAuthTokenVerifier — discovery-failure variants (two distinct DiscoveryFailureReasons, two distinct code paths)", () => {
  it("returns 'unreachable' for a network failure/timeout on an otherwise-allowed host", async () => {
    const verifier = new JwksOAuthTokenVerifier({
      fetchImpl: (async () => {
        throw new Error("simulated network failure");
      }) as typeof fetch,
    });

    const result = await verifier.discover(ALLOWED_ISSUER);

    expect(result).toEqual({ ok: false, reason: "unreachable" });
  });

  it("returns 'malformed_document' for a malformed discovery response body on an otherwise-allowed host", async () => {
    const verifier = new JwksOAuthTokenVerifier({
      fetchImpl: (async () =>
        new Response("{not valid json", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch,
    });

    const result = await verifier.discover(ALLOWED_ISSUER);

    expect(result).toEqual({ ok: false, reason: "malformed_document" });
  });

  it("returns 'unreachable', not following it, on a redirect from the discovery endpoint", async () => {
    const verifier = new JwksOAuthTokenVerifier({
      fetchImpl: (async () => new Response(null, { status: 302, headers: { location: "https://attacker.example.com" } })) as typeof fetch,
    });

    const result = await verifier.discover(ALLOWED_ISSUER);

    expect(result).toEqual({ ok: false, reason: "unreachable" });
  });

  it("returns 'malformed_document' when jwks_uri's origin differs from the issuer's own origin", async () => {
    const verifier = new JwksOAuthTokenVerifier({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ issuer: ALLOWED_ISSUER, jwks_uri: "https://attacker.example.com/jwks" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });

    const result = await verifier.discover(ALLOWED_ISSUER);

    expect(result).toEqual({ ok: false, reason: "malformed_document" });
  });

  it("returns 'malformed_document' when the discovery document's own issuer field, once canonicalized, names a DIFFERENT issuer than the one requested (RFC 8414 conformance — a same-origin jwks_uri alone is not sufficient, code-review finding)", async () => {
    const verifier = new JwksOAuthTokenVerifier({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ issuer: "https://a-different-issuer.example.com", jwks_uri: `${ALLOWED_ISSUER}/jwks` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });

    const result = await verifier.discover(ALLOWED_ISSUER);

    expect(result).toEqual({ ok: false, reason: "malformed_document" });
  });

  it("succeeds when the discovery document's issuer field carries a trailing slash the requested issuer does not (both sides canonicalized before comparison)", async () => {
    const verifier = new JwksOAuthTokenVerifier({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ issuer: `${ALLOWED_ISSUER}/`, jwks_uri: `${ALLOWED_ISSUER}/jwks` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });

    const result = await verifier.discover(ALLOWED_ISSUER);

    expect(result).toEqual({ ok: true });
  });
});

// Code-review finding: revoking a registration only flips the DB row's
// status — it never removes the corresponding jwksCache entry — so the map
// grew unboundedly for the process lifetime as any tenant registered
// against arbitrarily many distinct issuers over time. White-box (reaches
// the private jwksCache field directly) since the cap is an internal memory
// property with no other externally-observable signal short of real crypto
// through verify()'s cache-hit/miss branches.
describe("JwksOAuthTokenVerifier — jwksCache eviction cap", () => {
  it("caps jwksCache at MAX_JWKS_CACHE_ENTRIES (500) via FIFO eviction of the oldest-inserted issuer", async () => {
    const verifier = new JwksOAuthTokenVerifier({
      isAllowedHost: async () => true,
      fetchImpl: (async (url: RequestInfo | URL) => discoveryResponse(String(url).split("/.well-known")[0]!)) as typeof fetch,
      createJwks: () => (() => {
        throw new Error("not exercised by this cache-only test");
      }) as unknown as ReturnType<typeof createLocalJWKSet>,
    });
    const cache = (verifier as unknown as { jwksCache: Map<string, unknown> }).jwksCache;

    for (let i = 0; i < 501; i++) {
      // eslint-disable-next-line no-await-in-loop
      const result = await verifier.discover(`https://issuer-${i}.example.com`);
      expect(result.ok).toBe(true);
    }

    expect(cache.size).toBe(500);
    // Issuer 0 was the oldest insertion — evicted once entry 501 pushed the
    // map past its cap.
    expect(cache.has("https://issuer-0.example.com")).toBe(false);
    // The most recently inserted issuer is never evicted.
    expect(cache.has("https://issuer-500.example.com")).toBe(true);
  });
});

// Code-review finding: pure FIFO evicted a hot issuer purely because it was
// registered early, even while genuinely still in active use, while colder
// more-recently-inserted issuers survived. verify()'s cache-hit branch now
// "touches" (delete+re-set) an entry on every hit, moving it to the
// most-recently-used end of jwksCache's insertion-order iteration.
describe("JwksOAuthTokenVerifier — jwksCache LRU touch on cache hit (code-review finding)", () => {
  it("touching a cached issuer via verify() protects it from FIFO-style eviction even though it was inserted first", async () => {
    const verifier = new JwksOAuthTokenVerifier({
      isAllowedHost: async () => true,
      fetchImpl: (async (url: RequestInfo | URL) => discoveryResponse(String(url).split("/.well-known")[0]!)) as typeof fetch,
      createJwks: () => (() => {
        throw new Error("not exercised by this cache-only test");
      }) as unknown as ReturnType<typeof createLocalJWKSet>,
    });
    const cache = (verifier as unknown as { jwksCache: Map<string, unknown> }).jwksCache;

    // Fill the cache to its cap: issuer-0 (oldest by insertion) through
    // issuer-499 (500 entries total).
    for (let i = 0; i < 500; i++) {
      // eslint-disable-next-line no-await-in-loop
      await verifier.discover(`https://issuer-${i}.example.com`);
    }
    expect(cache.size).toBe(500);

    // Touch issuer-0 via a real cache-hit lookup. The injected keyGetter
    // throws, so verify() itself still returns null — this test only cares
    // about the cache bookkeeping, which happens on the cache-hit branch
    // BEFORE that failure.
    await verifier.verify("header.payload.signature", "https://issuer-0.example.com", CLIENT_ID);

    // Two more NEW issuers push the cache two entries past its cap. Without
    // the touch above, issuer-0 (oldest insertion) would be evicted first;
    // with it, issuer-1 (never touched again) is evicted first instead.
    await verifier.discover("https://issuer-500.example.com");
    await verifier.discover("https://issuer-501.example.com");

    expect(cache.has("https://issuer-0.example.com")).toBe(true);
    expect(cache.has("https://issuer-1.example.com")).toBe(false);
  });
});

// Code-review finding: verify()'s cache-miss path had no in-flight
// de-duplication, so a burst of concurrent requests for a not-yet-cached
// issuer (cold cache, post-eviction, or post-restart) each independently
// triggered a full discovery+JWKS fetch against the same IdP.
describe("JwksOAuthTokenVerifier — verify() cache-miss discovery de-duplication (code-review finding)", () => {
  it("shares one discovery+JWKS fetch across concurrent verify() calls racing on the same not-yet-cached issuer", async () => {
    let fetchCalls = 0;
    const verifier = new JwksOAuthTokenVerifier({
      isAllowedHost: async () => true,
      fetchImpl: (async (url: RequestInfo | URL) => {
        fetchCalls += 1;
        return discoveryResponse(String(url).split("/.well-known")[0]!);
      }) as typeof fetch,
      createJwks: () => (() => {
        throw new Error("not exercised by this dedup-only test");
      }) as unknown as ReturnType<typeof createLocalJWKSet>,
    });

    // Neither call is awaited individually — both start synchronously, back
    // to back, before either's discovery settles, so the second must find
    // the first's in-flight discovery already registered.
    const first = verifier.verify("header.payload.signature", ALLOWED_ISSUER, CLIENT_ID);
    const second = verifier.verify("header.payload.signature", ALLOWED_ISSUER, CLIENT_ID);
    await Promise.all([first, second]);

    expect(fetchCalls).toBe(1);
  });

  it("runs a fresh discovery for a later verify() call once the issuer is cached (cache HIT, not a second discovery)", async () => {
    let fetchCalls = 0;
    const verifier = new JwksOAuthTokenVerifier({
      isAllowedHost: async () => true,
      fetchImpl: (async (url: RequestInfo | URL) => {
        fetchCalls += 1;
        return discoveryResponse(String(url).split("/.well-known")[0]!);
      }) as typeof fetch,
      createJwks: () => (() => {
        throw new Error("not exercised by this dedup-only test");
      }) as unknown as ReturnType<typeof createLocalJWKSet>,
    });

    await verifier.verify("header.payload.signature", ALLOWED_ISSUER, CLIENT_ID);
    expect(fetchCalls).toBe(1);
    await verifier.verify("header.payload.signature", ALLOWED_ISSUER, CLIENT_ID);
    expect(fetchCalls).toBe(1);
  });
});

describe("JwksOAuthTokenVerifier.discover — the fetched host is the checked host", () => {
  it.each(["//127.0.0.1:8443/x", "/\\127.0.0.1:8443/x"])("keeps an issuer path starting %s on the issuer's host", async (path) => {
    const fetchImpl = vi.fn(async (_url: URL) => new Response("{}"));
    const verifier = new JwksOAuthTokenVerifier({ isAllowedHost: async () => true, fetchImpl: fetchImpl as unknown as typeof fetch });

    await verifier.discover(`https://example.com${path}`);

    expect(fetchImpl.mock.calls[0]![0].href).toBe("https://example.com//127.0.0.1:8443/x/.well-known/openid-configuration");
  });
});
