// Shared mock OIDC/JWKS HTTP-server test fixture — a real local
// `node:http` server (rule-testing rule 7: integration/E2E suites use real
// dependencies, never a mocked library) plus real `jose` RSA key generation
// and JWT signing. Extracted (code-review finding) from four independent,
// near-identical hand-copied implementations that had already drifted in
// shape (single-key vs. rotation-capable jwksKeys getter, with/without a
// `/token` endpoint, fixed vs. parameterized claims):
//   - packages/identity/src/adapters/http/jwks-oauth-token-verifier.integration.test.ts
//   - packages/accounts/src/adapters/http/oidc-client-http.integration.test.ts
//   - apps/server/src/__tests__/m9-sso-login.e2e.test.ts
//   - apps/server/src/__tests__/m11-oidc-machine-credentials.e2e.test.ts
// A future fixture bug (wrong alg/kid handling, a missing discovery field)
// now only needs to be found and fixed in one place.
//
// This package is TEST-ONLY (mirrors crypto/net-guards/lazy-load/framing's
// own "no plausible second backing technology, skip the ceremony" carve-out
// — docs/rules/architecture.md "Apply DDD/hexagonal — don't cargo-cult it")
// — every consumer takes it as a devDependency, never a runtime one, and it
// is never wired at any composition root.

import type { AddressInfo } from "node:net";
import * as http from "node:http";

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";

export interface ProviderKeys {
  kid: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicJwk: Record<string, unknown>;
}

/** One real RS256 key pair, exported as the JWK shape a discovery document's
 *  `jwks_uri` response serves. `publicKey` (raw, not just the JWK form) is
 *  kept for callers that need to forge an algorithm-confusion attack token
 *  (HS256 signed with the RSA public key's bytes as the HMAC secret). */
export async function generateProviderKeys(kid: string): Promise<ProviderKeys> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(publicKey);
  return { kid, privateKey, publicKey, publicJwk: { ...jwk, kid, alg: "RS256", use: "sig" } };
}

export interface MockOidcProviderConfig {
  /** Called fresh on every `/jwks` request — a plain `() => [keys.publicJwk]`
   *  for a single, never-rotated key; swap the returned array mid-test for
   *  key-rotation scenarios. */
  jwksKeys: () => Record<string, unknown>[];
  /** Serves `POST /token` when provided; omit for discovery+JWKS-only
   *  callers that never exercise a real authorization-code exchange. The
   *  request body is drained before this is called (its own content is
   *  never asserted on by any of this fixture's current callers) so a
   *  caller that ignores its `req` argument still leaves the socket clean. */
  tokenResponse?: (issuerUrl: string, req: http.IncomingMessage) => Promise<{ status: number; body: unknown }>;
}

function readBody(req: http.IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    req.on("data", () => {
      // Drained, never accumulated — no current caller asserts on the raw
      // request body.
    });
    req.on("end", () => resolve());
  });
}

/** Starts a real local mock OIDC provider on an ephemeral loopback port,
 *  serving `/.well-known/openid-configuration`, `/jwks`, and (if configured)
 *  `/token`. Never serves `/authorize` — no fixture consumer drives a real
 *  browser through it. */
export async function startMockOidcProvider(config: MockOidcProviderConfig): Promise<{ url: string; close: () => Promise<void> }> {
  let issuerUrl = "";
  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.url === "/.well-known/openid-configuration" && req.method === "GET") {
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
      if (req.url === "/jwks" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: config.jwksKeys() }));
        return;
      }
      if (req.url === "/token" && req.method === "POST" && config.tokenResponse) {
        await readBody(req);
        const { status, body } = await config.tokenResponse(issuerUrl, req);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
        return;
      }
      res.writeHead(404);
      res.end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  issuerUrl = `http://127.0.0.1:${port}`;
  return { url: issuerUrl, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** Lower-level primitive `signToken` (below) is built on — signs whatever
 *  `claims` object is given verbatim, no shape validation or defaults beyond
 *  `iss`/`iat`/`exp`/the signing key's own `kid`/`alg`. Exists for callers
 *  that deliberately need to sign a malformed/invalid claims object (e.g.
 *  proving a verifier rejects a non-string `sub` or a non-boolean
 *  `email_verified`, or a fixed-audience convention a single call site wants
 *  baked into its own thin local wrapper) — most callers want `signToken`'s
 *  typed claims instead. */
export async function signTokenWithRawClaims(
  keys: ProviderKeys,
  issuer: string,
  claims: Record<string, unknown>,
  options: { expiresIn?: string | Date; headerOverrides?: Record<string, unknown> } = {},
): Promise<string> {
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: keys.kid, ...options.headerOverrides })
    .setIssuer(issuer)
    .setIssuedAt();
  jwt.setExpirationTime(options.expiresIn ?? new Date(Date.now() + 5 * 60_000));
  return jwt.sign(keys.privateKey);
}

export interface SignTokenClaims {
  iss: string;
  aud?: string;
  azp?: string;
  sub?: string;
  email?: string;
  email_verified?: boolean;
  /** Defaults to 5 minutes from now; pass a past Date to test clock-tolerance
   *  boundaries. */
  exp?: Date;
}

/** Signs a real RS256 JWT (unless `headerOverrides` picks a different `alg`
 *  — e.g. `{ alg: "HS256" }` for an algorithm-confusion forgery, in which
 *  case `keys.privateKey` is ignored by the caller in favor of its own
 *  forged secret and this function is not used for that step). */
export async function signToken(keys: ProviderKeys, claims: SignTokenClaims, headerOverrides: Record<string, unknown> = {}): Promise<string> {
  return signTokenWithRawClaims(
    keys,
    claims.iss,
    { azp: claims.azp, aud: claims.aud, sub: claims.sub ?? "svc-a", email: claims.email, email_verified: claims.email_verified },
    { expiresIn: claims.exp, headerOverrides },
  );
}
