// On-demand Ed25519 key generation / license-JWT signing, built on `jose` —
// the reusable primitive `tokens.ts`'s four canonical fixtures were produced
// with (mirrors `oidc-test-fixtures/src/mock-oidc-provider.ts`'s
// `signTokenWithRawClaims`, the same "lower-level primitive most callers
// don't need directly" shape). Nothing in this file runs at module load —
// every export here is a function a caller invokes explicitly, so importing
// this module (or this package's barrel) never performs key generation,
// signing, or any other non-deterministic work as a side effect.
//
// Use this when a test needs a fixture the four canonical ones in tokens.ts
// don't cover (e.g. a second independent key set, or a claims shape variant)
// — not to regenerate tokens.ts's own fixtures, which are committed
// precisely so every consumer sees byte-identical tokens forever.

import { generateKeyPair, SignJWT, type CryptoKey } from "jose";

export interface TestOnlyKeyPair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

/** Generates a fresh, random Ed25519 key pair — TEST-ONLY, never persisted
 *  by this function, never the key backing any of tokens.ts's committed
 *  fixtures. Explicit, on-demand only (Design note above). */
export async function generateTestOnlyLicenseKeyPair(): Promise<TestOnlyKeyPair> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  return { publicKey, privateKey };
}

export interface SignTestOnlyLicenseTokenClaims {
  licenseId: string;
  licenseeName: string;
  /** Seconds since epoch, matching the real License JWT's numeric `nbf`/`exp`
   *  claims — pass `Math.floor(date.getTime() / 1000)` from a caller's own
   *  fixed Date, never `Date.now()`, to keep whatever fixture this produces
   *  reproducible. */
  nbf: number;
  exp: number;
  products: string[];
}

/** Signs an EdDSA license JWT with an explicit `kid` and private key —
 *  the exact construction `packages/licensing`'s `JwtLicenseValidator`
 *  verifies (EdDSA alg, `kid` header, licenseId/licenseeName/nbf/exp/products
 *  claims). Callers control every claim value, so this can also produce a
 *  deliberately-wrong-key or deliberately-off-window token, not only valid
 *  ones. */
export async function signTestOnlyLicenseToken(
  kid: string,
  privateKey: CryptoKey,
  claims: SignTestOnlyLicenseTokenClaims,
): Promise<string> {
  return new SignJWT({
    licenseId: claims.licenseId,
    licenseeName: claims.licenseeName,
    products: claims.products,
  })
    .setProtectedHeader({ alg: "EdDSA", kid })
    .setNotBefore(claims.nbf)
    .setExpirationTime(claims.exp)
    .sign(privateKey);
}
