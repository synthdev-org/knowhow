// Unit test for HttpOidcClient.buildAuthorizeUrl — pure, synchronous,
// no I/O, so it's a plain unit test on the adapter directly (rule-testing
// rule 7's "if nothing real is involved, it's a unit test"), distinct from
// oidc-client-http.integration.test.ts, which exercises discover()/
// exchangeCode()/JWKS verification against a real local HTTP server.

import { describe, expect, it } from "vitest";

import { HttpOidcClient } from "./oidc-client-http.js";

function client(): HttpOidcClient {
  return new HttpOidcClient({ isAllowedIssuerHost: () => Promise.resolve(true), timeoutMs: 2_000 });
}

describe("HttpOidcClient.buildAuthorizeUrl", () => {
  it("builds a {issuer}/authorize URL carrying every RFC 6749/7636 query param this adapter assembles", () => {
    const url = client().buildAuthorizeUrl({
      issuer: "https://idp.example.com",
      clientId: "client-abc",
      redirectUri: "https://knowhow.example.com/api/accounts/sso/callback",
      state: "state-value",
      nonce: "nonce-1",
      pkceChallenge: "challenge-value",
    });

    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe("https://idp.example.com/authorize");
    expect(parsed.searchParams.get("response_type")).toBe("code");
    expect(parsed.searchParams.get("client_id")).toBe("client-abc");
    expect(parsed.searchParams.get("redirect_uri")).toBe("https://knowhow.example.com/api/accounts/sso/callback");
    expect(parsed.searchParams.get("scope")).toBe("openid email");
    expect(parsed.searchParams.get("state")).toBe("state-value");
    expect(parsed.searchParams.get("code_challenge")).toBe("challenge-value");
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("is pure and synchronous — no I/O, never consults isAllowedIssuerHost", async () => {
    let hostChecked = false;
    const instance = new HttpOidcClient({ isAllowedIssuerHost: () => { hostChecked = true; return Promise.resolve(true); }, timeoutMs: 2_000 });

    instance.buildAuthorizeUrl({
      issuer: "https://idp.example.com",
      clientId: "c",
      redirectUri: "https://x/callback",
      state: "s",
      nonce: "nonce-1",
      pkceChallenge: "p",
    });

    expect(hostChecked).toBe(false);
  });

  it("preserves an issuer with a non-root path when deriving the /authorize path", () => {
    const url = client().buildAuthorizeUrl({
      issuer: "https://idp.example.com/oauth2/default",
      clientId: "c",
      redirectUri: "https://x/callback",
      state: "s",
      nonce: "nonce-1",
      pkceChallenge: "p",
    });

    expect(new URL(url).pathname).toBe("/oauth2/default/authorize");
  });

  it("strips ALL trailing slashes from the issuer path, not just one, when deriving the /authorize path", () => {
    const url = client().buildAuthorizeUrl({
      issuer: "https://idp.example.com//",
      clientId: "c",
      redirectUri: "https://x/callback",
      state: "s",
      nonce: "nonce-1",
      pkceChallenge: "p",
    });

    expect(new URL(url).pathname).toBe("/authorize");
  });

  it("strips ONLY the trailing slash run, leaving the rest of a non-root path intact, when deriving the /authorize path", () => {
    // A regex that isn't anchored to the end of the string would instead
    // strip the FIRST slash run it finds — the path's own leading slash —
    // leaving the trailing "//" behind and producing a mangled
    // "/oauth2///authorize" instead of "/oauth2/authorize".
    const url = client().buildAuthorizeUrl({
      issuer: "https://idp.example.com/oauth2//",
      clientId: "c",
      redirectUri: "https://x/callback",
      state: "s",
      nonce: "nonce-1",
      pkceChallenge: "p",
    });

    expect(new URL(url).pathname).toBe("/oauth2/authorize");
  });
});

// discover()/exchangeCode() are otherwise real-HTTP-server integration tests
// (oidc-client-http.integration.test.ts, rule-testing rule 7). These two
// cases are the exception: an issuer string that fails `new URL()` parsing
// is rejected before any I/O is attempted, so they're pure unit tests.
describe("HttpOidcClient.discover() — invalid issuer string, no I/O", () => {
  it("returns a typed 'invalid_response' failure for an issuer that isn't a valid URL, without consulting isAllowedIssuerHost", async () => {
    let hostChecked = false;
    const instance = new HttpOidcClient({
      isAllowedIssuerHost: () => {
        hostChecked = true;
        return Promise.resolve(true);
      },
      timeoutMs: 2_000,
    });

    const result = await instance.discover("not a valid url");

    expect(result).toEqual({ ok: false, reason: "invalid_response" });
    expect(hostChecked).toBe(false);
  });
});

describe("HttpOidcClient.exchangeCode() — invalid issuer string, no I/O", () => {
  it("returns a typed 'idp_unavailable' failure for an issuer that isn't a valid URL, without consulting isAllowedIssuerHost", async () => {
    let hostChecked = false;
    const instance = new HttpOidcClient({
      isAllowedIssuerHost: () => {
        hostChecked = true;
        return Promise.resolve(true);
      },
      timeoutMs: 2_000,
    });

    const result = await instance.exchangeCode({
      issuer: "not a valid url",
      clientId: "client-abc",
      clientSecret: "s3cr3t",
      authorizationCode: "auth-code",
      redirectUri: "https://knowhow.example.com/api/accounts/sso/callback",
      pkceVerifier: "verifier",
      expectedNonce: "nonce-1",
    });

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
    expect(hostChecked).toBe(false);
  });
});
