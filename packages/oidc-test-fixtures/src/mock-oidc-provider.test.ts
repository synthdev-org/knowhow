// Unit tests for the shared mock-OIDC-provider fixture itself (rule-testing
// rule 1 — new logic requires a unit test in the same change, same
// "test-support helper gets its own test file" precedent as apps/server/src/
// __tests__/support/schema-reset.test.ts). Proves the fixture's own
// behavior directly — discovery/JWKS/token-endpoint shapes, real-key
// generation, real JWT signing — so every consumer can trust it without
// re-proving these basics itself.

import { jwtVerify } from "jose";
import { afterEach, describe, expect, it } from "vitest";

import { generateProviderKeys, signToken, signTokenWithRawClaims, startMockOidcProvider } from "./mock-oidc-provider.js";

describe("generateProviderKeys", () => {
  it("returns an RS256 key pair whose publicJwk carries the given kid", async () => {
    const keys = await generateProviderKeys("key-1");

    expect(keys.kid).toBe("key-1");
    expect(keys.publicJwk).toMatchObject({ kid: "key-1", alg: "RS256", use: "sig", kty: "RSA" });
  });

  it("returns distinct key pairs on repeated calls", async () => {
    const a = await generateProviderKeys("key-1");
    const b = await generateProviderKeys("key-1");

    expect(a.publicJwk.n).not.toBe(b.publicJwk.n);
  });
});

describe("startMockOidcProvider", () => {
  let activeServer: { url: string; close: () => Promise<void> } | undefined;

  afterEach(async () => {
    await activeServer?.close();
    activeServer = undefined;
  });

  it("serves a discovery document whose fields all resolve against the server's own ephemeral origin", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [keys.publicJwk] });

    const response = await fetch(`${activeServer.url}/.well-known/openid-configuration`);
    const document = await response.json();

    expect(document).toEqual({
      issuer: activeServer.url,
      authorization_endpoint: `${activeServer.url}/authorize`,
      token_endpoint: `${activeServer.url}/token`,
      jwks_uri: `${activeServer.url}/jwks`,
    });
  });

  it("serves whatever jwksKeys() currently returns, re-evaluated on every request (key-rotation support)", async () => {
    const oldKeys = await generateProviderKeys("key-old");
    const newKeys = await generateProviderKeys("key-new");
    let published = [oldKeys.publicJwk];
    activeServer = await startMockOidcProvider({ jwksKeys: () => published });

    const before = await (await fetch(`${activeServer.url}/jwks`)).json();
    expect(before.keys).toEqual([oldKeys.publicJwk]);

    published = [oldKeys.publicJwk, newKeys.publicJwk];
    const after = await (await fetch(`${activeServer.url}/jwks`)).json();
    expect(after.keys).toEqual([oldKeys.publicJwk, newKeys.publicJwk]);
  });

  it("404s on /token when no tokenResponse is configured (discovery+JWKS-only callers)", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({ jwksKeys: () => [keys.publicJwk] });

    const response = await fetch(`${activeServer.url}/token`, { method: "POST" });

    expect(response.status).toBe(404);
  });

  it("serves the configured tokenResponse on POST /token, draining the request body first", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      jwksKeys: () => [keys.publicJwk],
      tokenResponse: async (issuerUrl) => ({ status: 200, body: { id_token: `stub-token-for-${issuerUrl}` } }),
    });

    const response = await fetch(`${activeServer.url}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=authorization_code&code=abc",
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id_token: `stub-token-for-${activeServer.url}` });
  });
});

describe("signToken", () => {
  it("signs a real RS256 JWT carrying iss/aud/azp/sub/email/email_verified, verifiable against the matching public key", async () => {
    const keys = await generateProviderKeys("key-1");

    const token = await signToken(keys, {
      iss: "https://idp.example.com",
      aud: "client-abc",
      azp: "client-abc",
      sub: "svc-a",
      email: "user@acme.com",
      email_verified: true,
    });

    const { payload, protectedHeader } = await jwtVerify(token, keys.publicKey, { algorithms: ["RS256"] });
    expect(protectedHeader).toMatchObject({ alg: "RS256", kid: "key-1" });
    expect(payload).toMatchObject({
      iss: "https://idp.example.com",
      aud: "client-abc",
      azp: "client-abc",
      sub: "svc-a",
      email: "user@acme.com",
      email_verified: true,
    });
  });

  it("defaults sub to 'svc-a' and omits unset optional claims entirely, rather than serializing them as null", async () => {
    const keys = await generateProviderKeys("key-1");

    const token = await signToken(keys, { iss: "https://idp.example.com" });

    const { payload } = await jwtVerify(token, keys.publicKey, { algorithms: ["RS256"] });
    expect(payload.sub).toBe("svc-a");
    expect("aud" in payload).toBe(false);
    expect("azp" in payload).toBe(false);
    expect("email" in payload).toBe(false);
  });

  it("defaults exp to 5 minutes from now, and honors an explicit exp override for clock-tolerance-boundary tests", async () => {
    const keys = await generateProviderKeys("key-1");
    const past = new Date(Date.now() - 90_000);

    const defaultExpToken = await signToken(keys, { iss: "https://idp.example.com" });
    const overriddenExpToken = await signToken(keys, { iss: "https://idp.example.com", exp: past });

    const { payload: defaultPayload } = await jwtVerify(defaultExpToken, keys.publicKey, { algorithms: ["RS256"] });
    expect(defaultPayload.exp).toBeGreaterThan(Date.now() / 1000);

    // Outside jose's default zero clock tolerance — proves exp was honored,
    // not silently ignored.
    await expect(jwtVerify(overriddenExpToken, keys.publicKey, { algorithms: ["RS256"] })).rejects.toThrow();
  });

  it("honors headerOverrides — e.g. a different alg for an algorithm-confusion forgery test", async () => {
    const keys = await generateProviderKeys("key-1");

    const token = await signToken(keys, { iss: "https://idp.example.com" }, { typ: "JWT", extra: "value" });

    const [headerB64] = token.split(".");
    const header = JSON.parse(Buffer.from(headerB64!, "base64url").toString());
    expect(header).toMatchObject({ alg: "RS256", kid: "key-1", typ: "JWT", extra: "value" });
  });
});

describe("signTokenWithRawClaims", () => {
  it("signs whatever claims object is given verbatim — no shape validation — for callers testing a verifier's own runtime checks", async () => {
    const keys = await generateProviderKeys("key-1");

    // Deliberately malformed shapes (sub as a number, email_verified as a
    // string) — exactly what a caller proving a verifier rejects bad claim
    // types needs to sign.
    const token = await signTokenWithRawClaims(keys, "https://idp.example.com", { sub: 12345, email_verified: "true" });

    const [, payloadB64] = token.split(".");
    const payload = JSON.parse(Buffer.from(payloadB64!, "base64url").toString());
    expect(payload).toMatchObject({ sub: 12345, email_verified: "true", iss: "https://idp.example.com" });
  });

  it("defaults expiresIn to 5 minutes from now, and honors an explicit override", async () => {
    const keys = await generateProviderKeys("key-1");

    const token = await signTokenWithRawClaims(keys, "https://idp.example.com", {}, { expiresIn: "10m" });

    const { payload } = await jwtVerify(token, keys.publicKey, { algorithms: ["RS256"] });
    const tenMinutesFromNow = Date.now() / 1000 + 10 * 60;
    expect(payload.exp).toBeGreaterThan(Date.now() / 1000 + 9 * 60);
    expect(payload.exp).toBeLessThan(tenMinutesFromNow + 5);
  });
});
