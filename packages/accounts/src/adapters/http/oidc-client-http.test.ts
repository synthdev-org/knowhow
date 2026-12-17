// Unit test for HttpOidcClient.buildAuthorizeUrl — pure, synchronous,
// no I/O, so it's a plain unit test on the adapter directly (rule-testing
// rule 7's "if nothing real is involved, it's a unit test"), distinct from
// oidc-client-http.integration.test.ts, which exercises discover()/
// exchangeCode()/JWKS verification against a real local HTTP server.

import { generateKeyPairSync } from "node:crypto";

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { HttpOidcClient } from "./oidc-client-http.js";

function client(): HttpOidcClient {
  return new HttpOidcClient({ isAllowedIssuerHost: () => Promise.resolve(true), timeoutMs: 2_000 });
}

const AUTHORIZE_INPUT = {
  authorizationEndpoint: "https://accounts.example.com/o/oauth2/v2/auth",
  clientId: "client-abc",
  redirectUri: "https://knowhow.example.com/api/accounts/sso/callback",
  state: "state-value",
  nonce: "nonce-1",
  pkceChallenge: "challenge-value",
};

describe("HttpOidcClient.buildAuthorizeUrl", () => {
  it("adds every RFC 6749/7636 query param to the discovered authorization endpoint", () => {
    const parsed = new URL(client().buildAuthorizeUrl(AUTHORIZE_INPUT));

    expect(parsed.origin + parsed.pathname).toBe("https://accounts.example.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      response_type: "code",
      client_id: "client-abc",
      redirect_uri: "https://knowhow.example.com/api/accounts/sso/callback",
      scope: "openid email",
      state: "state-value",
      nonce: "nonce-1",
      code_challenge: "challenge-value",
      code_challenge_method: "S256",
    });
  });

  it("keeps the endpoint's own query string", () => {
    const url = client().buildAuthorizeUrl({ ...AUTHORIZE_INPUT, authorizationEndpoint: "https://idp.example.com/auth?tenant=acme" });

    expect(new URL(url).searchParams.get("tenant")).toBe("acme");
    expect(new URL(url).searchParams.get("state")).toBe("state-value");
  });

  it("is pure and synchronous — no I/O, never consults isAllowedIssuerHost", () => {
    let hostChecked = false;
    const instance = new HttpOidcClient({ isAllowedIssuerHost: () => { hostChecked = true; return Promise.resolve(true); }, timeoutMs: 2_000 });

    instance.buildAuthorizeUrl(AUTHORIZE_INPUT);

    expect(hostChecked).toBe(false);
  });
});

const ISSUER = "https://idp.example.com";
const DOCUMENT = {
  issuer: ISSUER,
  authorization_endpoint: "https://auth.example.net/authorize",
  token_endpoint: "https://token.example.net/token",
  jwks_uri: "https://keys.example.net/jwks",
};

describe("HttpOidcClient.discover() — document checks", () => {
  afterEach(() => vi.unstubAllGlobals());

  function discoverWith(document: unknown, allowed: (url: URL) => boolean = () => true) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(document))));
    return new HttpOidcClient({ isAllowedIssuerHost: async (url) => allowed(url), timeoutMs: 2_000 }).discover(ISSUER);
  }

  it("accepts endpoints on origins other than the issuer's", async () => {
    await expect(discoverWith(DOCUMENT)).resolves.toMatchObject({ ok: true });
  });

  it("accepts an issuer that differs only by a trailing slash", async () => {
    await expect(discoverWith({ ...DOCUMENT, issuer: `${ISSUER}/` })).resolves.toMatchObject({ ok: true });
  });

  it("rejects a document naming another issuer", async () => {
    await expect(discoverWith({ ...DOCUMENT, issuer: "https://evil.example.com" })).resolves.toEqual({ ok: false, reason: "issuer_mismatch" });
  });

  it.each(["auth.example.net", "token.example.net", "keys.example.net"])("rejects a disallowed endpoint host (%s)", async (host) => {
    await expect(discoverWith(DOCUMENT, (url) => url.hostname !== host)).resolves.toEqual({ ok: false, reason: "disallowed_host" });
  });
});

describe("HttpOidcClient.exchangeCode() — token endpoint authentication", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function tokenRequest(authMethods: string[] | undefined): Promise<{ headers: Record<string, string>; body: URLSearchParams }> {
    const fetchFake = vi.fn(async (url: URL, _init?: RequestInit) =>
      url.pathname === "/token"
        ? new Response("{}", { status: 400 })
        : new Response(JSON.stringify({ ...DOCUMENT, token_endpoint_auth_methods_supported: authMethods })),
    );
    vi.stubGlobal("fetch", fetchFake);
    await client().exchangeCode({
      issuer: ISSUER,
      clientId: "client id",
      clientSecret: "p:ss+w&rd",
      authorizationCode: "auth-code",
      redirectUri: "https://knowhow.example.com/api/accounts/sso/callback",
      pkceVerifier: "verifier",
      expectedNonce: "nonce-1",
    });
    const init = fetchFake.mock.calls.find(([url]) => url.pathname === "/token")![1]!;
    return { headers: init.headers as Record<string, string>, body: new URLSearchParams(init.body as string) };
  }

  it.each([[undefined], [["client_secret_basic"]]])("sends client_secret_basic, form-encoded, when post is not listed (%j)", async (methods) => {
    const { headers, body } = await tokenRequest(methods);

    expect(Buffer.from(headers.authorization!.replace("Basic ", ""), "base64").toString()).toBe("client+id:p%3Ass%2Bw%26rd");
    expect(body.has("client_secret")).toBe(false);
    expect(body.has("client_id")).toBe(false);
  });

  it.each([
    [401, "{}"],
    [400, '{"error":"invalid_client"}'],
  ])("reports a %i %s from the token endpoint as invalid_client", async (status, responseBody) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => (url.pathname === "/token" ? new Response(responseBody, { status }) : new Response(JSON.stringify(DOCUMENT)))),
    );

    await expect(
      client().exchangeCode({ issuer: ISSUER, clientId: "c", clientSecret: "s", authorizationCode: "a", redirectUri: "https://knowhow.example.com/cb", pkceVerifier: "v", expectedNonce: "n" }),
    ).resolves.toEqual({ ok: false, reason: "invalid_client" });
  });

  it("treats a 400 with an unreadable body as a refused code, not a refused client", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => (url.pathname === "/token" ? new Response("<html>", { status: 400 }) : new Response(JSON.stringify(DOCUMENT)))),
    );

    await expect(
      client().exchangeCode({ issuer: ISSUER, clientId: "c", clientSecret: "s", authorizationCode: "a", redirectUri: "https://knowhow.example.com/cb", pkceVerifier: "v", expectedNonce: "n" }),
    ).resolves.toEqual({ ok: false, reason: "invalid_grant" });
  });

  it("sends client_secret_post when the provider lists it", async () => {
    const { headers, body } = await tokenRequest(["client_secret_basic", "client_secret_post"]);

    expect(headers.authorization).toBeUndefined();
    expect(body.get("client_id")).toBe("client id");
    expect(body.get("client_secret")).toBe("p:ss+w&rd");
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

describe("HttpOidcClient — response body size cap", () => {
  afterEach(() => vi.unstubAllGlobals());

  const INPUT = {
    issuer: ISSUER,
    clientId: "client-abc",
    clientSecret: "s3cr3t",
    authorizationCode: "auth-code",
    redirectUri: "https://knowhow.example.com/api/accounts/sso/callback",
    pkceVerifier: "verifier",
    expectedNonce: "nonce-1",
  };
  // Only the header has to parse for jose to go and fetch the keys.
  const ID_TOKEN = `${Buffer.from('{"alg":"RS256","kid":"k"}').toString("base64url")}.e30.c2ln`;

  /** Serves an endless body at `oversizedPath` and normal answers elsewhere. */
  function idpWithEndlessBody(oversizedPath: string) {
    const cancel = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const { pathname } = new URL(input);
      if (pathname === oversizedPath) {
        return new Response(new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(new Uint8Array(64 * 1024).fill(32)), cancel }));
      }
      return new Response(JSON.stringify(pathname === "/token" ? { id_token: ID_TOKEN } : DOCUMENT));
    }));
    return cancel;
  }

  it("rejects an oversized discovery document", async () => {
    const cancel = idpWithEndlessBody("/.well-known/openid-configuration");
    await expect(client().discover(ISSUER)).resolves.toEqual({ ok: false, reason: "invalid_response" });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
  });

  it.each([
    ["/token", "idp_unavailable"],
    ["/jwks", "invalid_signature"],
  ])("stops reading an oversized %s body", async (path, reason) => {
    const cancel = idpWithEndlessBody(path);
    await expect(client().exchangeCode(INPUT)).resolves.toEqual({ ok: false, reason });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
  });
});

describe("HttpOidcClient.discover() — the fetched host is the checked host", () => {
  it.each(["//127.0.0.1:8443/x", "/\\127.0.0.1:8443/x"])("keeps an issuer path starting %s on the issuer's host", async (path) => {
    const fetchFake = vi.fn(async (_url: URL) => new Response("{}"));
    vi.stubGlobal("fetch", fetchFake);

    await new HttpOidcClient({ isAllowedIssuerHost: async () => true, timeoutMs: 2_000 }).discover(`https://example.com${path}`);

    expect(fetchFake.mock.calls[0]![0].href).toBe("https://example.com//127.0.0.1:8443/x/.well-known/openid-configuration");
  });
});

describe("HttpOidcClient — JWKS resolver cache", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("drops the oldest resolver once an IdP has named too many key URIs", async () => {
    let jwksUri = "";
    vi.stubGlobal("fetch", vi.fn(async (url: URL) =>
      new Response(JSON.stringify(url.pathname === "/token" ? { id_token: "not-a-jwt" } : { ...DOCUMENT, jwks_uri: jwksUri })),
    ));
    const created: string[] = [];
    const instance = new HttpOidcClient({
      isAllowedIssuerHost: () => Promise.resolve(true),
      timeoutMs: 2_000,
      createJwks: (uri) => {
        created.push(uri);
        return () => Promise.reject(new Error("no key"));
      },
    });
    const signInWith = async (name: string) => {
      jwksUri = `https://keys.example.net/${name}`;
      await instance.exchangeCode({
        issuer: ISSUER,
        clientId: "client-abc",
        clientSecret: "secret",
        authorizationCode: "auth-code",
        redirectUri: "https://knowhow.example.com/api/accounts/sso/callback",
        pkceVerifier: "verifier",
        expectedNonce: "nonce-1",
      });
    };

    for (let i = 0; i <= 256; i++) await signInWith(`k${i}`);
    created.length = 0;
    await signInWith("k256");
    await signInWith("k0");

    expect(created).toEqual(["https://keys.example.net/k0"]);
  });
});

describe("HttpOidcClient.exchangeCode() — failure cause metric", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const INPUT = {
    issuer: ISSUER,
    clientId: "client-abc",
    clientSecret: "s3cr3t",
    authorizationCode: "auth-code",
    redirectUri: "https://knowhow.example.com/api/accounts/sso/callback",
    pkceVerifier: "verifier",
    expectedNonce: "nonce-1",
  };

  // Node KeyObjects, so one private key can sign with algorithms outside the allowlist.
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let otherKeys: Awaited<ReturnType<typeof generateKeyPair>>;
  let jwks: string;
  beforeAll(async () => {
    otherKeys = await generateKeyPair("RS256");
    jwks = JSON.stringify({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: "k" }] });
  });

  async function idToken(
    claims: Record<string, unknown> = {},
    signWith: Parameters<SignJWT["sign"]>[0] = keys.privateKey,
    alg = "RS256",
  ): Promise<string> {
    return new SignJWT({ iss: ISSUER, sub: "sub-1", aud: "client-abc", nonce: "nonce-1", exp: Math.floor(Date.now() / 1000) + 300, ...claims })
      .setProtectedHeader({ alg, kid: "k" })
      .sign(signWith);
  }

  async function exchange(answers: { token?: () => Response; jwks?: () => Response; allowed?: (url: URL) => boolean }) {
    const tokenExchangeFailures = { add: vi.fn() };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const good = await idToken();
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const { pathname } = new URL(input);
      if (pathname === "/token") return answers.token?.() ?? new Response(JSON.stringify({ id_token: good }));
      if (pathname === "/jwks") return answers.jwks?.() ?? new Response(jwks);
      return new Response(JSON.stringify(DOCUMENT));
    }));
    const result = await new HttpOidcClient({
      isAllowedIssuerHost: async (url) => answers.allowed?.(url) ?? true,
      timeoutMs: 2_000,
      metrics: { tokenExchangeFailures },
    }).exchangeCode(INPUT);
    return { result, add: tokenExchangeFailures.add, warn };
  }

  const answer = (body: string, status = 200) => () => new Response(body, { status });
  const tokenOf = (jwt: string) => answer(JSON.stringify({ id_token: jwt }));

  it.each([
    ["host_not_allowed", "idp_unavailable", async () => ({ allowed: (url: URL) => url.hostname !== "idp.example.com" })],
    ["token_unreachable", "idp_unavailable", async () => ({ token: (): Response => { throw new TypeError("fetch failed"); } })],
    ["token_http_status", "idp_unavailable", async () => ({ token: answer("", 503) })],
    ["token_http_status", "idp_unavailable", async () => ({ token: answer("", 302) })],
    ["token_bad_response", "idp_unavailable", async () => ({ token: answer("<html>") })],
    ["token_bad_response", "idp_unavailable", async () => ({ token: answer("{}") })],
    ["jwks_unavailable", "invalid_signature", async () => ({ jwks: answer("", 503) })],
    ["jwks_unavailable", "invalid_signature", async () => ({ jwks: (): Response => { throw new TypeError("fetch failed"); } })],
    ["claim_invalid", "invalid_signature", async () => ({ token: tokenOf(await idToken({ exp: 1 })) })],
    ["claim_invalid", "invalid_signature", async () => ({ token: tokenOf(await idToken({ aud: "someone-else" })) })],
    ["claim_invalid", "invalid_signature", async () => ({ token: tokenOf(await idToken({ iss: "https://evil.example.com" })) })],
    // Signed by the published key: only the algorithm allowlist refuses these.
    ["alg_not_allowed", "invalid_signature", async () => ({ token: tokenOf(await idToken({}, keys.privateKey, "PS256")) })],
    ["alg_not_allowed", "invalid_signature", async () => ({ token: tokenOf(await idToken({}, keys.privateKey, "RS384")) })],
    ["signature", "invalid_signature", async () => ({ token: tokenOf(await idToken({}, otherKeys.privateKey)) })],
    ["signature", "invalid_signature", async () => ({ token: tokenOf("not-a-jwt") })],
    ["signature", "invalid_signature", async () => ({
      token: tokenOf(
        await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "k", crit: ["x"], x: 1 }).sign(keys.privateKey, { crit: { x: true } }),
      ),
    })],
  ])("counts and logs %s, keeping the %s result", async (cause, reason, answers) => {
    const { result, add, warn } = await exchange(await answers());

    expect(result).toEqual({ ok: false, reason });
    expect(add).toHaveBeenCalledExactlyOnceWith(1, { cause });
    expect(warn).toHaveBeenCalledExactlyOnceWith("accounts: OIDC token exchange failed", { issuer: ISSUER, cause });
  });

  it("checks the token endpoint host again right before the POST, not only during discovery", async () => {
    let checks = 0;
    const { result, add } = await exchange({
      // Allowed while discovery looks at it, refused by the time of the call.
      allowed: (url) => url.hostname !== "token.example.net" || ++checks === 1,
    });

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
    expect(add).toHaveBeenCalledExactlyOnceWith(1, { cause: "host_not_allowed" });
  });

  it("counts nothing for a good exchange", async () => {
    const { result, add } = await exchange({});

    expect(result).toMatchObject({ ok: true });
    expect(add).not.toHaveBeenCalled();
  });

  it.each([
    [401, "{}"],
    [400, "{}"],
  ])("leaves a %i from the token endpoint to login.failures", async (status, body) => {
    const { add } = await exchange({ token: answer(body, status) });

    expect(add).not.toHaveBeenCalled();
  });
});
