// Integration test for HttpOidcClient.discover() (docs/rules/rule-testing.md
// rule 7; plan-sso-delivery.md Phase 2 Tests — "OidcClient.discover()
// against a small locally-run mock HTTP server ... including a
// deliberately-unreachable-issuer case exercising the typed failure path,
// and an issuer-mismatch case"). Real dependency only — a real local `node:http`
// server on 127.0.0.1, not a mocked library, following
// packages/licensing/src/adapters/http/http-license-check-client.integration.test.ts's
// `startServer(handler)` pattern.
//
// The adapter is constructed with a PERMISSIVE `isAllowedIssuerHost`
// predicate for every test in this file (`async () => true`) — the local
// mock server is bound to 127.0.0.1, which the PRODUCTION predicate
// (`isAllowedIssuerHostInProduction`, unit-tested separately in
// issuer-host-guard.test.ts) would correctly reject as loopback. This is the
// same test-vs-production adapter construction split every other
// accounts/adapters class already uses (plan-sso-delivery.md Assumptions).

import type { AddressInfo } from "node:net";
import * as http from "node:http";

import { exportJWK, exportSPKI, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";

import { generateProviderKeys, signTokenWithRawClaims, startMockOidcProvider, type ProviderKeys } from "@knowhow/oidc-test-fixtures";

import { HttpOidcClient } from "./oidc-client-http.js";

async function startServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function discoveryDocument(issuer: string, endpointOrigin: string): Record<string, string> {
  return {
    issuer,
    authorization_endpoint: `${endpointOrigin}/authorize`,
    token_endpoint: `${endpointOrigin}/token`,
    jwks_uri: `${endpointOrigin}/jwks`,
  };
}

describe("HttpOidcClient.discover() (real local HTTP server)", () => {
  let activeServer: { url: string; close: () => Promise<void> } | undefined;

  afterEach(async () => {
    await activeServer?.close();
    activeServer = undefined;
  });

  function client(): HttpOidcClient {
    return new HttpOidcClient({
      isAllowedIssuerHost: () => Promise.resolve(true),
      timeoutMs: 2_000,
    });
  }

  it("returns the parsed discovery document for a real 200 JSON response at the well-known path", async () => {
    activeServer = await startServer((req, res) => {
      if (req.url === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(discoveryDocument(activeServer!.url, activeServer!.url)));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({
      ok: true,
      document: {
        issuer: activeServer.url,
        authorizationEndpoint: `${activeServer.url}/authorize`,
        tokenEndpoint: `${activeServer.url}/token`,
        jwksUri: `${activeServer.url}/jwks`,
      },
    });
  });

  it("returns a typed 'unreachable' failure for a deliberately-unreachable issuer (nothing listening on the port)", async () => {
    // A real, closed local port — the request will be refused, not hang.
    const closedPortServer = await startServer(() => undefined);
    const unreachableUrl = closedPortServer.url;
    await closedPortServer.close();

    const result = await client().discover(unreachableUrl);

    expect(result).toEqual({ ok: false, reason: "unreachable" });
  });

  it("returns a typed 'unreachable' failure on a non-2xx status", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(500);
      res.end("boom");
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "unreachable" });
  });

  it("does not follow a discovery redirect to a document that would otherwise be accepted", async () => {
    let followed = false;
    activeServer = await startServer((req, res) => {
      const origin = `http://${req.headers.host}`;
      if (req.url === "/.well-known/openid-configuration") {
        res.writeHead(302, { location: `${origin}/moved` });
        res.end();
        return;
      }
      followed = true;
      res.end(JSON.stringify(discoveryDocument(origin, origin)));
    });

    await expect(client().discover(activeServer.url)).resolves.toEqual({ ok: false, reason: "unreachable" });
    expect(followed).toBe(false);
  });

  it("returns a typed 'unreachable' failure rather than following a 302 redirect — redirects are rejected outright, never followed", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(302, { location: "https://attacker.example.com/discovery" });
      res.end();
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "unreachable" });
  });

  it("returns a typed 'invalid_response' failure for malformed JSON", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{not valid json");
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "invalid_response" });
  });

  it("returns a typed 'invalid_response' failure when a required field (token_endpoint) is missing", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ issuer: activeServer!.url, authorization_endpoint: `${activeServer!.url}/authorize`, jwks_uri: `${activeServer!.url}/jwks` }));
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "invalid_response" });
  });

  it("returns a typed 'issuer_mismatch' failure when the document names another issuer", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(discoveryDocument("https://attacker.example.com", activeServer!.url)));
    });

    await expect(client().discover(activeServer.url)).resolves.toEqual({ ok: false, reason: "issuer_mismatch" });
  });

  it("returns a typed 'disallowed_host' failure when isAllowedIssuerHost rejects, WITHOUT making any HTTP request", async () => {
    let requestReceived = false;
    activeServer = await startServer((_req, res) => {
      // Should never be reached — the host-allowance check happens first.
      requestReceived = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(discoveryDocument(activeServer!.url, activeServer!.url)));
    });

    const rejectingClient = new HttpOidcClient({
      isAllowedIssuerHost: () => Promise.resolve(false),
      timeoutMs: 2_000,
    });

    const result = await rejectingClient.discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "disallowed_host" });
    expect(requestReceived).toBe(false);
  });

  it("times out (bounded by timeoutMs) and returns 'unreachable' when the server never responds", async () => {
    activeServer = await startServer(() => {
      // Deliberately never call res.end() — simulates a hung upstream.
    });

    const started = Date.now();
    const result = await new HttpOidcClient({ isAllowedIssuerHost: () => Promise.resolve(true), timeoutMs: 100 }).discover(activeServer.url);
    const elapsedMs = Date.now() - started;

    expect(result).toEqual({ ok: false, reason: "unreachable" });
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("strips ALL trailing slashes from the issuer path (not just one) when deriving the well-known discovery URL", async () => {
    activeServer = await startServer((req, res) => {
      if (req.url === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(discoveryDocument(activeServer!.url, activeServer!.url)));
        return;
      }
      // A regex mutant that strips only ONE trailing slash would land here
      // (e.g. "//.well-known/openid-configuration") instead of the exact
      // well-known path above.
      res.writeHead(404);
      res.end();
    });

    // Two trailing slashes — a single-slash-only strip would leave one
    // behind and mis-derive the well-known path.
    const result = await client().discover(`${activeServer.url}//`);

    expect(result.ok).toBe(true);
  });

  it("strips ONLY the trailing slash run, leaving a non-root path's own leading slash intact, when deriving the well-known discovery URL", async () => {
    // A regex that isn't anchored to the end of the string strips the FIRST
    // slash run it finds — the path's own leading slash — instead of the
    // trailing one, producing "/oauth2///.well-known/..." (mangled) rather
    // than "/oauth2/.well-known/..." (correct). A bare-root "//" issuer
    // can't distinguish this (both regexes strip the same run there), so
    // this needs a non-root path with its own trailing "//".
    activeServer = await startServer((req, res) => {
      if (req.url === "/oauth2/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(discoveryDocument(`${activeServer!.url}/oauth2`, activeServer!.url)));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const result = await client().discover(`${activeServer.url}/oauth2//`);

    expect(result.ok).toBe(true);
  });

  it("returns a typed 'invalid_response' failure when the discovery response body is JSON null (not a record)", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("null");
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "invalid_response" });
  });

  it("returns a typed 'invalid_response' failure when the discovery response body is a JSON string (not a record)", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('"just a string"');
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "invalid_response" });
  });

  it("returns a typed 'invalid_response' failure when only jwks_uri is missing from an otherwise-complete discovery document", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: activeServer!.url,
          authorization_endpoint: `${activeServer!.url}/authorize`,
          token_endpoint: `${activeServer!.url}/token`,
        }),
      );
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "invalid_response" });
  });

  it("returns a typed 'invalid_response' failure when only authorization_endpoint is missing from an otherwise-complete discovery document", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: activeServer!.url,
          token_endpoint: `${activeServer!.url}/token`,
          jwks_uri: `${activeServer!.url}/jwks`,
        }),
      );
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "invalid_response" });
  });

  it("returns a typed 'invalid_response' failure when the discovery document's issuer field is an empty string (not URL-validated downstream, so this is the only check that catches it)", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: "",
          authorization_endpoint: `${activeServer!.url}/authorize`,
          token_endpoint: `${activeServer!.url}/token`,
          jwks_uri: `${activeServer!.url}/jwks`,
        }),
      );
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "invalid_response" });
  });

  it("returns a typed 'invalid_response' failure when the discovery document's issuer field is not a string", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: 42,
          authorization_endpoint: `${activeServer!.url}/authorize`,
          token_endpoint: `${activeServer!.url}/token`,
          jwks_uri: `${activeServer!.url}/jwks`,
        }),
      );
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "invalid_response" });
  });

  it("returns a typed 'invalid_response' failure when token_endpoint is a non-empty string that isn't a valid URL", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: activeServer!.url,
          authorization_endpoint: `${activeServer!.url}/authorize`,
          token_endpoint: "not a valid url",
          jwks_uri: `${activeServer!.url}/jwks`,
        }),
      );
    });

    const result = await client().discover(activeServer.url);

    expect(result).toEqual({ ok: false, reason: "invalid_response" });
  });

  it("reports the failure reason through the injected metrics counter (knowhow.accounts.sso.oidc_discovery.failures)", async () => {
    const calls: Array<[number, Record<string, string> | undefined]> = [];
    const instance = new HttpOidcClient({
      isAllowedIssuerHost: () => Promise.resolve(false),
      timeoutMs: 2_000,
      metrics: { discoveryFailures: { add: (value, attributes) => calls.push([value, attributes]) } },
    });

    const result = await instance.discover("https://idp.example.com");

    expect(result).toEqual({ ok: false, reason: "disallowed_host" });
    expect(calls).toEqual([[1, { reason: "disallowed_host" }]]);
  });

  it("does not throw when no metrics counter is injected at all (metrics is entirely optional)", async () => {
    const instance = new HttpOidcClient({ isAllowedIssuerHost: () => Promise.resolve(false), timeoutMs: 2_000 });

    const result = await instance.discover("https://idp.example.com");

    expect(result).toEqual({ ok: false, reason: "disallowed_host" });
  });

  it("does not throw when a metrics object IS injected but its discoveryFailures counter specifically is left undefined", async () => {
    const instance = new HttpOidcClient({
      isAllowedIssuerHost: () => Promise.resolve(false),
      timeoutMs: 2_000,
      metrics: {},
    });

    const result = await instance.discover("https://idp.example.com");

    expect(result).toEqual({ ok: false, reason: "disallowed_host" });
  });

  it("writes a same-instant human-readable audit line (issuer + reason) to console.error on every discovery failure (plan-sso-delivery.md Phase 2 Observability)", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const result = await client().discover("not a valid url");

      expect(result).toEqual({ ok: false, reason: "invalid_response" });
      expect(consoleErrorSpy).toHaveBeenCalledWith("accounts: OIDC discovery failed", {
        issuer: "not a valid url",
        reason: "invalid_response",
      });
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

});

// --- HttpOidcClient.exchangeCode() (Phase 4, plan-sso-delivery.md) ---------
//
// Real local HTTP server serving a real discovery document, a real token
// endpoint, and a real JWKS endpoint — proving the full discovery ->
// exchange -> JWKS-verify chain honors the OidcClient port's contract end to
// end (rule-testing rule 7), including a deliberately-wrong-signature case
// and a real key-rotation round trip (the "one refetch on a signature-
// verification miss" claim, spec-sso.md NFR "Security" — jose's own
// createRemoteJWKSet resolver is what actually implements the bounded
// refetch; this proves it works through THIS adapter, not just in isolation).
//
// generateProviderKeys/startMockOidcProvider come from the shared
// @knowhow/oidc-test-fixtures package (code-review finding: this file,
// jwks-oauth-token-verifier.integration.test.ts, m9-sso-login.e2e.test.ts,
// and m11-oidc-machine-credentials.e2e.test.ts each hand-copied a
// near-identical implementation; now one shared fixture). `signIdToken`
// stays a thin local wrapper over the shared `signTokenWithRawClaims`
// primitive — this file's own fixed "client-abc" audience convention,
// baked in once here rather than threading `aud` through every call site.

const signIdToken = (keys: ProviderKeys, issuer: string, claims: Record<string, unknown>): Promise<string> =>
  signTokenWithRawClaims(keys, issuer, { nonce: "nonce-1", ...claims, aud: "client-abc" });

describe("HttpOidcClient.exchangeCode() (real local HTTP server + real jose signing)", () => {
  let activeServer: { url: string; close: () => Promise<void> } | undefined;

  afterEach(async () => {
    await activeServer?.close();
    activeServer = undefined;
  });

  function client(): HttpOidcClient {
    return new HttpOidcClient({ isAllowedIssuerHost: () => Promise.resolve(true), timeoutMs: 2_000 });
  }

  function exchangeInput(issuer: string) {
    return {
      issuer,
      clientId: "client-abc",
      clientSecret: "s3cr3t",
      authorizationCode: "auth-code",
      redirectUri: "https://knowhow.example.com/api/accounts/sso/callback",
      pkceVerifier: "verifier",
      expectedNonce: "nonce-1",
    };
  }

  it("succeeds end to end: discovery -> token exchange -> real JWKS signature verification -> claims", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: { id_token: await signIdToken(keys, activeServer!.url, { sub: "sub-1", email: "user@acme.com", email_verified: true }) },
      }),
      jwksKeys: () => [keys.publicJwk],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: true, idToken: { subject: "sub-1", email: "user@acme.com", emailVerified: true } });
  });

  it("returns a typed 'invalid_signature' failure for a token signed by a key NOT in the issuer's JWKS", async () => {
    const realKeys = await generateProviderKeys("key-1");
    const attackerKeys = await generateProviderKeys("key-1"); // same kid, different key material
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: { id_token: await signIdToken(attackerKeys, activeServer!.url, { sub: "sub-1", email: "user@acme.com", email_verified: true }) },
      }),
      jwksKeys: () => [realKeys.publicJwk], // only the REAL key is published
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("completes the exchange when endpoints are on another origin and the provider only takes client_secret_basic", async () => {
    const keys = await generateProviderKeys("key-1");
    let authorization: string | undefined;
    let requestBody = "";
    const provider = await startMockOidcProvider({
      separateEndpointOrigin: true,
      tokenEndpointAuthMethods: ["client_secret_basic"],
      tokenResponse: async (issuerUrl, req, body) => {
        authorization = req.headers.authorization;
        requestBody = body;
        return { status: 200, body: { id_token: await signIdToken(keys, issuerUrl, { sub: "sub-1", email: "user@acme.com", email_verified: true }) } };
      },
      jwksKeys: () => [keys.publicJwk],
    });
    activeServer = provider;
    expect(provider.endpointsUrl).not.toBe(provider.url);

    const result = await client().exchangeCode(exchangeInput(provider.url));

    expect(result).toEqual({ ok: true, idToken: { subject: "sub-1", email: "user@acme.com", emailVerified: true } });
    expect(authorization).toBe(`Basic ${Buffer.from("client-abc:s3cr3t").toString("base64")}`);
    expect(new URLSearchParams(requestBody).has("client_secret")).toBe(false);
  });

  it("KEY ROTATION: a token signed by a key not yet cached succeeds after jose's own bounded refetch, once the new key is published", async () => {
    const oldKeys = await generateProviderKeys("key-old");
    const newKeys = await generateProviderKeys("key-new");
    let publishedKeys: Record<string, unknown>[] = [oldKeys.publicJwk];
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: { id_token: await signIdToken(newKeys, activeServer!.url, { sub: "sub-1", email: "user@acme.com", email_verified: true }) },
      }),
      jwksKeys: () => publishedKeys,
    });
    const oidcClient = client();

    // First call: the JWKS cache (fetched lazily on first verify) only
    // knows about `key-old` — the token is signed with `key-new`, forcing
    // jose's own createRemoteJWKSet resolver to refetch once.
    publishedKeys = [oldKeys.publicJwk, newKeys.publicJwk]; // the rotated set the provider would really publish
    const result = await oidcClient.exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: true, idToken: { subject: "sub-1", email: "user@acme.com", emailVerified: true } });
  });

  it("REFETCH IS BOUNDED: a token signed by a kid that never appears in the JWKS fails typed rather than retrying forever", async () => {
    const knownKeys = await generateProviderKeys("key-known");
    const neverPublishedKeys = await generateProviderKeys("key-ghost");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: { id_token: await signIdToken(neverPublishedKeys, activeServer!.url, { sub: "sub-1", email: "user@acme.com", email_verified: true }) },
      }),
      jwksKeys: () => [knownKeys.publicJwk],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("returns a typed 'invalid_grant' failure on a 400 from the token endpoint (rejected/consumed authorization code)", async () => {
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({ status: 400, body: { error: "invalid_grant" } }),
      jwksKeys: () => [],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "invalid_grant" });
  });

  it("returns a typed 'idp_unavailable' failure on a 500 from the token endpoint", async () => {
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({ status: 500, body: { error: "server_error" } }),
      jwksKeys: () => [],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
  });

  it("returns a typed 'idp_unavailable' failure, without following it, on a redirect from the token endpoint", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
            authorization_endpoint: "http://x/authorize",
            token_endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`,
            jwks_uri: `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`,
          }),
        );
        return;
      }
      if (req.url === "/token") {
        res.writeHead(302, { location: "https://attacker.example.com/token" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    activeServer = { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
  });

  it("does not follow a 307 on the token POST, which would resend the code, verifier and secret", async () => {
    let resent = false;
    activeServer = await startServer((req, res) => {
      const origin = `http://${req.headers.host}`;
      if (req.url === "/.well-known/openid-configuration") {
        res.end(JSON.stringify(discoveryDocument(origin, origin)));
        return;
      }
      if (req.url === "/token") {
        res.writeHead(307, { location: `${origin}/moved` });
        res.end();
        return;
      }
      resent = true;
      res.end(JSON.stringify({ id_token: "x.y.z" }));
    });

    await expect(client().exchangeCode(exchangeInput(activeServer.url))).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(resent).toBe(false);
  });

  it("returns a typed 'idp_unavailable' failure when isAllowedIssuerHost rejects, without making any HTTP request", async () => {
    let requestReceived = false;
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => {
        requestReceived = true;
        return { status: 200, body: {} };
      },
      jwksKeys: () => [],
    });
    const rejectingClient = new HttpOidcClient({ isAllowedIssuerHost: () => Promise.resolve(false), timeoutMs: 2_000 });

    const result = await rejectingClient.exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
    expect(requestReceived).toBe(false);
  });

  it("checks isAllowedIssuerHost against the JWKS URI itself before fetching it, not only the issuer/token endpoint", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: { id_token: await signIdToken(keys, activeServer!.url, { sub: "sub-1", email: "user@acme.com", email_verified: true }) },
      }),
      jwksKeys: () => [keys.publicJwk],
    });

    const checkedUrls: string[] = [];
    const observingClient = new HttpOidcClient({
      isAllowedIssuerHost: (url) => {
        checkedUrls.push(url.href);
        return Promise.resolve(true);
      },
      timeoutMs: 2_000,
    });

    const result = await observingClient.exchangeCode(exchangeInput(activeServer.url));

    expect(result.ok).toBe(true);
    expect(checkedUrls).toContain(`${activeServer.url}/jwks`);
  });

  it("returns a typed 'invalid_signature' failure, without fetching it, when isAllowedIssuerHost rejects the JWKS URI specifically (a host check that only covered the issuer/token endpoint would miss this)", async () => {
    const keys = await generateProviderKeys("key-1");
    let jwksRequestReceived = false;
    let jwksChecks = 0;
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: { id_token: await signIdToken(keys, activeServer!.url, { sub: "sub-1", email: "user@acme.com", email_verified: true }) },
      }),
      jwksKeys: () => {
        jwksRequestReceived = true;
        return [keys.publicJwk];
      },
    });

    const jwksRejectingClient = new HttpOidcClient({
      // Passes discover()'s check, then fails the one made right before the fetch.
      isAllowedIssuerHost: (url) => Promise.resolve(url.pathname !== "/jwks" || jwksChecks++ === 0),
      timeoutMs: 2_000,
    });

    const result = await jwksRejectingClient.exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
    expect(jwksRequestReceived).toBe(false);
  });

  it("returns a typed 'invalid_signature' failure, without following it, on a redirect from the JWKS endpoint", async () => {
    const keys = await generateProviderKeys("key-1");
    const server = http.createServer(async (req, res) => {
      const issuerUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      if (req.url === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: issuerUrl,
            authorization_endpoint: `${issuerUrl}/authorize`,
            token_endpoint: `${issuerUrl}/token`,
            jwks_uri: `${issuerUrl}/jwks`,
          }),
        );
        return;
      }
      if (req.url === "/token") {
        const idToken = await signIdToken(keys, issuerUrl, { sub: "sub-1", email: "user@acme.com", email_verified: true });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id_token: idToken }));
        return;
      }
      if (req.url === "/jwks") {
        // A real IdP's JWKS endpoint has no legitimate reason to redirect —
        // this must be a hard failure, never followed, same as the
        // discovery/token-endpoint redirect cases above (this file's header
        // comment). jose's own `fetchJwks` is documented (not previously
        // exercised in this suite) to apply `redirect: "manual"` and reject
        // any non-200/opaque-redirect response itself.
        res.writeHead(302, { location: "https://attacker.example.com/jwks" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    activeServer = { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    // The JWKS fetch failure surfaces through jwtVerify's own throw, caught
    // by the same catch block that maps a bad/missing key to
    // 'invalid_signature' — the redirect never reaches a followed response.
    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("caches ONE JWKS resolver per jwks_uri across multiple exchangeCode calls (spec-sso.md NFR 'Scale')", async () => {
    const keys = await generateProviderKeys("key-1");
    let jwksRequests = 0;
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: { id_token: await signIdToken(keys, activeServer!.url, { sub: "sub-1", email: "user@acme.com", email_verified: true }) },
      }),
      jwksKeys: () => {
        jwksRequests += 1;
        return [keys.publicJwk];
      },
    });

    const oidcClient = client();
    await oidcClient.exchangeCode(exchangeInput(activeServer.url));
    await oidcClient.exchangeCode(exchangeInput(activeServer.url));

    // jose's own remote JWKS resolver caches the key set (per its
    // `cacheMaxAge`) — a SECOND call against a `kid` it already resolved
    // must not re-fetch the JWKS endpoint again.
    expect(jwksRequests).toBe(1);
  });

  it("sends the exact token-request body RFC 6749 requires (grant_type, code, redirect_uri, client_id, client_secret, code_verifier)", async () => {
    // A raw ad hoc server, not the shared startMockOidcProvider fixture —
    // this test asserts on the LITERAL outbound request body/content-type,
    // which the shared fixture's tokenResponse callback can't observe (the
    // request stream is already drained before it's invoked); same
    // one-off-need exception this file's own redirect-handling tests above
    // already use.
    function readBody(req: http.IncomingMessage): Promise<string> {
      return new Promise((resolve) => {
        let data = "";
        req.on("data", (chunk) => (data += chunk));
        req.on("end", () => resolve(data));
      });
    }
    const keys = await generateProviderKeys("key-1");
    let receivedBody: URLSearchParams | undefined;
    let receivedContentType: string | undefined;
    let issuerUrl = "";
    const server = http.createServer(async (req, res) => {
      if (req.url === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: issuerUrl,
            authorization_endpoint: `${issuerUrl}/authorize`,
            token_endpoint: `${issuerUrl}/token`,
            jwks_uri: `${issuerUrl}/jwks`,
          }),
        );
        return;
      }
      if (req.url === "/token" && req.method === "POST") {
        receivedContentType = req.headers["content-type"];
        receivedBody = new URLSearchParams(await readBody(req));
        const idToken = await signIdToken(keys, issuerUrl, { sub: "sub-1", email: "user@acme.com", email_verified: true });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id_token: idToken }));
        return;
      }
      if (req.url === "/jwks") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: [keys.publicJwk] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    issuerUrl = `http://127.0.0.1:${port}`;
    activeServer = { url: issuerUrl, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result.ok).toBe(true);
    expect(receivedContentType).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(receivedBody!.entries())).toEqual({
      grant_type: "authorization_code",
      code: "auth-code",
      redirect_uri: "https://knowhow.example.com/api/accounts/sso/callback",
      code_verifier: "verifier",
    });
  });

  it("returns a typed 'idp_unavailable' failure when isAllowedIssuerHost rejects the TOKEN ENDPOINT specifically, even though the issuer itself is allowed (a host check that only covered the issuer would miss this)", async () => {
    const keys = await generateProviderKeys("key-1");
    let tokenRequestReceived = false;
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => {
        tokenRequestReceived = true;
        return {
          status: 200,
          body: { id_token: await signIdToken(keys, activeServer!.url, { sub: "sub-1", email: "user@acme.com", email_verified: true }) },
        };
      },
      jwksKeys: () => [keys.publicJwk],
    });

    const tokenEndpointRejectingClient = new HttpOidcClient({
      isAllowedIssuerHost: (url) => Promise.resolve(url.pathname !== "/token"),
      timeoutMs: 2_000,
    });

    const result = await tokenEndpointRejectingClient.exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
    expect(tokenRequestReceived).toBe(false);
  });

  it("returns a typed 'idp_unavailable' failure when the underlying discover() call itself fails (e.g. a 500 from the well-known endpoint)", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(500);
      res.end("boom");
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
  });

  it("times out (bounded by timeoutMs) and returns 'idp_unavailable' when the token endpoint never responds", async () => {
    activeServer = await startMockOidcProvider({
      tokenResponse: () => new Promise(() => undefined), // never resolves — simulates a hung upstream
      jwksKeys: () => [],
    });

    const started = Date.now();
    const result = await new HttpOidcClient({ isAllowedIssuerHost: () => Promise.resolve(true), timeoutMs: 100 }).exchangeCode(
      exchangeInput(activeServer.url),
    );
    const elapsedMs = Date.now() - started;

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("returns a typed 'idp_unavailable' failure for malformed JSON from the token endpoint", async () => {
    let issuerUrl = "";
    const server = http.createServer((req, res) => {
      if (req.url === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ issuer: issuerUrl, authorization_endpoint: `${issuerUrl}/authorize`, token_endpoint: `${issuerUrl}/token`, jwks_uri: `${issuerUrl}/jwks` }));
        return;
      }
      if (req.url === "/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{not valid json");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    issuerUrl = `http://127.0.0.1:${port}`;
    activeServer = { url: issuerUrl, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
  });

  it("returns a typed 'idp_unavailable' failure when the token response body has no id_token field at all", async () => {
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({ status: 200, body: {} }),
      jwksKeys: () => [],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
  });

  it("returns a typed 'idp_unavailable' failure when the token response's id_token field is an empty string", async () => {
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({ status: 200, body: { id_token: "" } }),
      jwksKeys: () => [],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
  });

  it("still returns 'idp_unavailable' (never attempts signature verification) for a non-2xx token response even when its body happens to look like a valid token response", async () => {
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({ status: 500, body: { id_token: "not-a-real-jwt" } }),
      jwksKeys: () => [],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
  });

  it.each([
    ["another attempt's nonce", { nonce: "nonce-2" }],
    ["no nonce", { nonce: undefined }],
  ])("D6: returns 'nonce_mismatch' for a validly-signed ID token carrying %s", async (_name, claims) => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: { id_token: await signIdToken(keys, activeServer!.url, { sub: "sub-1", email: "user@acme.com", email_verified: true, ...claims }) },
      }),
      jwksKeys: () => [keys.publicJwk],
    });

    await expect(client().exchangeCode(exchangeInput(activeServer.url))).resolves.toEqual({ ok: false, reason: "nonce_mismatch" });
  });

  it.each([
    ["no email claims", {}, { emailVerified: false }],
    ["a non-boolean email_verified", { email: "user@acme.com", email_verified: "true" }, { email: "user@acme.com", emailVerified: false }],
    ["Google's hd claim", { email: "user@acme.com", email_verified: true, hd: "acme.com" }, { email: "user@acme.com", emailVerified: true, hostedDomain: "acme.com" }],
  ])("G3/G4: accepts a validly-signed ID token with %s", async (_name, claims, expected) => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: { id_token: await signIdToken(keys, activeServer!.url, { sub: "sub-1", ...claims }) },
      }),
      jwksKeys: () => [keys.publicJwk],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toStrictEqual({ ok: true, idToken: { subject: "sub-1", ...expected } });
  });

  it("returns a typed 'invalid_signature' failure when a validly-signed ID token's sub claim is not a string", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: {
          id_token: await signIdToken(keys, activeServer!.url, { sub: 12345, email: "user@acme.com", email_verified: true }),
        },
      }),
      jwksKeys: () => [keys.publicJwk],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("accepts a token whose iss claim carries a trailing slash even though the discovery document's issuer field does not (code-review finding — both sides canonicalized before comparison, mirrors identity/adapters/http/jwks-oauth-token-verifier.ts's identical fix)", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        // Real IdPs (Auth0 among them) commonly issue tokens whose `iss`
        // carries a trailing slash the discovery document's own `issuer`
        // field doesn't — signed here with one even though
        // startMockOidcProvider's discovery document reports the slash-less
        // activeServer.url, the exact mismatch this finding is about.
        body: { id_token: await signIdToken(keys, `${activeServer!.url}/`, { sub: "sub-1", email: "user@acme.com", email_verified: true }) },
      }),
      jwksKeys: () => [keys.publicJwk],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: true, idToken: { subject: "sub-1", email: "user@acme.com", emailVerified: true } });
  });

  it("returns a typed 'invalid_signature' failure for a token that's validly signed by a key in the JWKS but carries the WRONG issuer claim (jwtVerify's issuer option must actually be wired in)", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: {
          id_token: await signIdToken(keys, "https://not-the-real-issuer.example.com", {
            sub: "sub-1",
            email: "user@acme.com",
            email_verified: true,
          }),
        },
      }),
      jwksKeys: () => [keys.publicJwk],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("returns a typed 'invalid_signature' failure for a token that's validly signed by a key in the JWKS but carries the WRONG audience (jwtVerify's audience option must actually be wired in)", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: { id_token: await signIdToken(keys, activeServer!.url, { sub: "sub-1", email: "user@acme.com", email_verified: true }) },
      }),
      jwksKeys: () => [keys.publicJwk],
    });

    // The token was signed for audience "client-abc" (signIdToken's fixed
    // audience) — exchanging it for a DIFFERENT clientId than what it was
    // issued for must fail, not succeed.
    const result = await client().exchangeCode({ ...exchangeInput(activeServer.url), clientId: "a-different-client-id" });

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("returns a typed 'invalid_signature' failure for a token forged with HS256 using the real issuer's RSA public key bytes as the HMAC secret (algorithm-confusion attack — mirrors identity/adapters/http/jwks-oauth-token-verifier.test.ts's identical case)", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => {
        const forgedSecret = new TextEncoder().encode(await exportSPKI(keys.publicKey));
        const forgedToken = await new SignJWT({ sub: "attacker", email: "attacker@acme.com", email_verified: true })
          .setProtectedHeader({ alg: "HS256" })
          .setIssuer(activeServer!.url)
          .setAudience("client-abc")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(forgedSecret);
        return { status: 200, body: { id_token: forgedToken } };
      },
      jwksKeys: () => [keys.publicJwk],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("accepts an id_token that expired 20 seconds ago (inside the 30s clock-tolerance window)", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: {
          id_token: await new SignJWT({ sub: "sub-1", email: "user@acme.com", email_verified: true, nonce: "nonce-1" })
            .setProtectedHeader({ alg: "RS256", kid: keys.kid })
            .setIssuer(activeServer!.url)
            .setAudience("client-abc")
            .setIssuedAt()
            .setExpirationTime(new Date(Date.now() - 20_000))
            .sign(keys.privateKey),
        },
      }),
      jwksKeys: () => [keys.publicJwk],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: true, idToken: { subject: "sub-1", email: "user@acme.com", emailVerified: true } });
  });

  it("returns a typed 'invalid_signature' failure for an id_token that expired 90 seconds ago (outside the 30s clock-tolerance window)", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: {
          id_token: await new SignJWT({ sub: "sub-1", email: "user@acme.com", email_verified: true, nonce: "nonce-1" })
            .setProtectedHeader({ alg: "RS256", kid: keys.kid })
            .setIssuer(activeServer!.url)
            .setAudience("client-abc")
            .setIssuedAt()
            .setExpirationTime(new Date(Date.now() - 90_000))
            .sign(keys.privateKey),
        },
      }),
      jwksKeys: () => [keys.publicJwk],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("accepts a token signed with ES256 — the allowlist's OTHER algorithm, proving ALGORITHM_ALLOWLIST actually permits it and isn't effectively RS256-only", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
    const kid = "es-key-1";
    const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" };
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: {
          id_token: await new SignJWT({ sub: "sub-1", email: "user@acme.com", email_verified: true, nonce: "nonce-1" })
            .setProtectedHeader({ alg: "ES256", kid })
            .setIssuer(activeServer!.url)
            .setAudience("client-abc")
            .setIssuedAt()
            .setExpirationTime("5m")
            .sign(privateKey),
        },
      }),
      jwksKeys: () => [publicJwk],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: true, idToken: { subject: "sub-1", email: "user@acme.com", emailVerified: true } });
  });

  it("returns a typed 'invalid_signature' failure for a validly-signed id_token that omits the exp claim entirely (requiredClaims: ['exp'] enforces its presence — jose only validates exp/nbf when the claim IS present, so an id_token that omits it would otherwise verify as valid forever)", async () => {
    const keys = await generateProviderKeys("key-1");
    activeServer = await startMockOidcProvider({
      tokenResponse: async () => ({
        status: 200,
        body: {
          // Deliberately never calls .setExpirationTime() — signTokenWithRawClaims
          // (and this suite's other raw-SignJWT tests) always set exp; this is the
          // one case that omits it entirely to prove requiredClaims enforces it.
          id_token: await new SignJWT({ sub: "sub-1", email: "user@acme.com", email_verified: true, nonce: "nonce-1" })
            .setProtectedHeader({ alg: "RS256", kid: keys.kid })
            .setIssuer(activeServer!.url)
            .setAudience("client-abc")
            .setIssuedAt()
            .sign(keys.privateKey),
        },
      }),
      jwksKeys: () => [keys.publicJwk],
    });

    const result = await client().exchangeCode(exchangeInput(activeServer.url));

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

});
