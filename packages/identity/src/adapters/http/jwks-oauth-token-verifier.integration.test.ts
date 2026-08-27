// Integration test for JwksOAuthTokenVerifier (docs/rules/rule-testing.md
// rule 7; docs/plans/plan-oidc-machine-credentials.md Phase 1 "Tests").
// Real dependency only — a real local node:http server on 127.0.0.1, not a
// mocked library, via the shared @knowhow/oidc-test-fixtures mock provider
// (code-review finding: this file, oidc-client-http.integration.test.ts,
// m9-sso-login.e2e.test.ts, and m11-oidc-machine-credentials.e2e.test.ts
// each hand-copied a near-identical implementation; now one shared fixture
// — identity/ still never imports @knowhow/accounts, this is a devDependency
// on a test-only leaf package, same "no plausible second backing
// technology" carve-out as crypto/net-guards/lazy-load/framing).
//
// The adapter is constructed with a PERMISSIVE isAllowedHost predicate for
// every test in this file (`async () => true`) — the local mock server is
// bound to 127.0.0.1, which the PRODUCTION predicate
// (isAllowedHostInProduction, unit-tested separately in
// base-url-guard.test.ts and exercised for real against literal IPs in
// jwks-oauth-token-verifier.test.ts) would correctly reject as loopback.
//
// This is the actual proof that JwksOAuthTokenVerifier's cryptographic
// verification is correct against real HTTP and a real key pair, not
// merely that OAuthResolver's branching logic calls the right port method
// (that's oauth-resolver.test.ts's job, against faked ports).

import { SignJWT } from "jose";
import { afterEach, describe, expect, it } from "vitest";

import { generateProviderKeys, signToken, startMockOidcProvider } from "@knowhow/oidc-test-fixtures";

import { JwksOAuthTokenVerifier } from "./jwks-oauth-token-verifier.js";

const CLIENT_ID = "client-abc";

describe("JwksOAuthTokenVerifier (real local HTTP server + real jose signing)", () => {
  let activeServer: { url: string; close: () => Promise<void> } | undefined;

  afterEach(async () => {
    await activeServer?.close();
    activeServer = undefined;
  });

  function verifier(): JwksOAuthTokenVerifier {
    return new JwksOAuthTokenVerifier({ isAllowedHost: () => Promise.resolve(true) });
  }

  it("succeeds end to end: discovery -> JWKS fetch -> real signature verification -> subject", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [keys.publicJwk] });
    const token = await signToken(keys, { iss: activeServer.url, azp: CLIENT_ID });

    await expect(verifier().verify(token, activeServer.url, CLIENT_ID)).resolves.toEqual({ subject: "svc-a" });
  });

  it("discover() succeeds against the real discovery document", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [keys.publicJwk] });

    await expect(verifier().discover(activeServer.url)).resolves.toEqual({ ok: true });
  });

  it("rejects an expired token (outside the 30s clock-tolerance window)", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [keys.publicJwk] });
    const token = await signToken(keys, { iss: activeServer.url, azp: CLIENT_ID, exp: new Date(Date.now() - 90_000) });

    await expect(verifier().verify(token, activeServer.url, CLIENT_ID)).resolves.toBeNull();
  });

  it("rejects a token whose iss does not match the registered issuer", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [keys.publicJwk] });
    const token = await signToken(keys, { iss: "https://a-completely-different-issuer.example.com", azp: CLIENT_ID });

    await expect(verifier().verify(token, activeServer.url, CLIENT_ID)).resolves.toBeNull();
  });

  it("rejects a token whose azp/aud does not match the registered clientId", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [keys.publicJwk] });
    const token = await signToken(keys, { iss: activeServer.url, azp: "a-different-client" });

    await expect(verifier().verify(token, activeServer.url, CLIENT_ID)).resolves.toBeNull();
  });

  it("rejects an alg:none / unsigned token", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [keys.publicJwk] });
    // An "unsecured" compact JWT — header {"alg":"none"}, no signature segment.
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ iss: activeServer.url, azp: CLIENT_ID, sub: "svc-a" })).toString("base64url");
    const unsignedToken = `${header}.${payload}.`;

    await expect(verifier().verify(unsignedToken, activeServer.url, CLIENT_ID)).resolves.toBeNull();
  });

  it("rejects a token forged with HS256 against the real issuer's public key bytes (algorithm confusion) — real HTTP JWKS, not the fast in-process case", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [keys.publicJwk] });
    const forgedSecret = new TextEncoder().encode(JSON.stringify(keys.publicJwk));
    const forgedToken = await new SignJWT({ azp: CLIENT_ID, sub: "attacker" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(activeServer.url)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(forgedSecret);

    await expect(verifier().verify(forgedToken, activeServer.url, CLIENT_ID)).resolves.toBeNull();
  });

  it("accepts a token expired 20 seconds ago (inside the 30s clock-tolerance window) against real HTTP", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [keys.publicJwk] });
    const token = await signToken(keys, { iss: activeServer.url, azp: CLIENT_ID, exp: new Date(Date.now() - 20_000) });

    await expect(verifier().verify(token, activeServer.url, CLIENT_ID)).resolves.toEqual({ subject: "svc-a" });
  });

  it("CACHE-REBUILD-AFTER-RESTART: a second, freshly-constructed instance (standing in for a second apps/server replica, empty in-memory cache) re-runs the SSRF-guarded discovery-and-JWKS path on a cache miss rather than failing", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [keys.publicJwk] });
    const token = await signToken(keys, { iss: activeServer.url, azp: CLIENT_ID });

    // First instance never even sees this issuer — simulates a fresh
    // process/replica that never handled this issuer's registration.
    const freshInstance = verifier();

    await expect(freshInstance.verify(token, activeServer.url, CLIENT_ID)).resolves.toEqual({ subject: "svc-a" });
  });

  it("KEY ROTATION: a fresh instance's first-ever fetch picks up an already-rotated key set (both old and new keys published, realistic overlap window)", async () => {
    // jose's own createRemoteJWKSet resolver throttles a same-run REFETCH to
    // once per `cooldownDuration` (30s default) to prevent abuse — a
    // same-test forced refetch immediately after an initial fetch is not a
    // realistic thing to assert against without an artificial wait, so this
    // (like oidc-client-http.integration.test.ts's own equivalent "KEY
    // ROTATION" case) proves the resolver's first-ever fetch correctly sees
    // whatever key set the provider currently publishes, including a
    // rotated-in key — not a mid-run forced-refetch race.
    const oldKeys = await generateProviderKeys("key-old");
    const newKeys = await generateProviderKeys("key-new");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [oldKeys.publicJwk, newKeys.publicJwk] });
    const instance = verifier();

    const newToken = await signToken(newKeys, { iss: activeServer.url, azp: CLIENT_ID });

    await expect(instance.verify(newToken, activeServer.url, CLIENT_ID)).resolves.toEqual({ subject: "svc-a" });
  });
});
