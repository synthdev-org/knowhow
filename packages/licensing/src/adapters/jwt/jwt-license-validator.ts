// `LicenseValidator` adapter for spec-licensing.md Decision 1 (self-hosted
// offline verification): Ed25519-signed JWTs checked against a build-time
// embedded public-key set, keyed by `keyVersion` (the JWT's own `kid`
// header). No env var reads here — the key set is injected via the
// constructor (architecture rule 5, wiring belongs at the composition root).
//
// JUDGMENT CALL (flagged in the delivery report): the domain port
// (`LicenseValidator.verify`) returns its result *synchronously*, but
// `jose` v6 is unconditionally backed by WebCryptoAPI (`jose.cryptoRuntime
// === "WebCryptoAPI"`), whose `importKey`/`verify` primitives are
// Promise-only in every runtime, Node included — there is no code path that
// makes `jose.jwtVerify`/`jose.importSPKI` synchronous. Honoring the sync
// port literally (so a caller doing `if (validator.verify(...).ok)` isn't
// silently handed a truthy Promise) therefore requires doing the actual
// Ed25519 signature check via `node:crypto`'s synchronous `verify()`
// instead of `jose.jwtVerify`. `jose` is still used for the parts of its
// API that already are synchronous — `decodeProtectedHeader` (to read
// `kid` before touching the signature, for the revocation short-circuit)
// and `decodeJwt` (to read the verified-signature-holder's claims). This
// also sidesteps classic JWT "alg confusion": the header's `alg` is only
// read for a cheap early rejection, never used to pick which algorithm the
// signature is checked with — that is always Ed25519, keyed by `kid`.

import { createPublicKey, verify as verifyEd25519Signature, type KeyObject } from "node:crypto";
import { decodeJwt, decodeProtectedHeader } from "jose";

import type { License } from "../../domain/license.js";
import type { LicenseValidator } from "../../domain/license-validator.js";

export type JwtLicenseValidatorKeys = Record<
  string,
  { publicKeyPem: string; revoked: boolean }
>;

/** Claims a license JWT's payload is required to carry (spec-licensing.md Decision 1). */
interface LicenseClaims {
  licenseId?: unknown;
  licenseeName?: unknown;
  nbf?: unknown;
  exp?: unknown;
  products?: unknown;
}

const EXPECTED_ALG = "EdDSA";

interface ParsedKey {
  /** `null` when this keyVersion's PEM failed to parse — `verify()` then
   * falls through to `invalid_signature` for it, exactly as a per-call parse
   * failure did before this was hoisted into the constructor. */
  publicKey: KeyObject | null;
  revoked: boolean;
}

export class JwtLicenseValidator implements LicenseValidator {
  private readonly parsedKeys: Record<string, ParsedKey>;

  constructor(keys: JwtLicenseValidatorKeys) {
    // Parse each key's PEM once, here, rather than on every verify() call —
    // the key set is injected once at boot and never changes for the
    // process's lifetime (this file's own header comment). A revoked key's
    // PEM is never parsed at all (mirrors the old behavior: verify()'s
    // revocation short-circuit below always ran BEFORE createPublicKey was
    // ever reached for that kid, so a revoked key's PEM could be malformed
    // without ever surfacing an error).
    this.parsedKeys = {};
    for (const [kid, entry] of Object.entries(keys)) {
      let publicKey: KeyObject | null = null;
      if (!entry.revoked) {
        try {
          publicKey = createPublicKey(entry.publicKeyPem);
        } catch {
          publicKey = null;
        }
      }
      this.parsedKeys[kid] = { publicKey, revoked: entry.revoked };
    }
  }

  verify(
    token: string,
    now: Date,
  ): { ok: true; license: License } | { ok: false; reason: "invalid_signature" } | { ok: false; reason: "expired"; notAfter: Date } {
    let header;
    try {
      header = decodeProtectedHeader(token);
    } catch {
      return { ok: false, reason: "invalid_signature" };
    }

    const kid = header.kid;
    // Key-compromise short-circuit (Decision 1): a revoked keyVersion fails
    // BEFORE any signature/time check ever runs, regardless of whether the
    // token's own nbf/exp window would otherwise be valid.
    const parsedKey = kid ? this.parsedKeys[kid] : undefined;
    if (!kid || !parsedKey || parsedKey.revoked || parsedKey.publicKey === null) {
      return { ok: false, reason: "invalid_signature" };
    }

    if (header.alg !== EXPECTED_ALG) {
      return { ok: false, reason: "invalid_signature" };
    }

    const parts = token.split(".");
    if (parts.length !== 3) {
      return { ok: false, reason: "invalid_signature" };
    }
    const [encodedHeader, encodedPayload, encodedSignature] = parts;

    let signatureValid: boolean;
    try {
      const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, "utf8");
      const signature = Buffer.from(encodedSignature, "base64url");
      // `algorithm: null` — Ed25519 has a built-in hash; passing an
      // explicit digest name is invalid for this key type in node:crypto.
      signatureValid = verifyEd25519Signature(null, signingInput, parsedKey.publicKey, signature);
    } catch {
      return { ok: false, reason: "invalid_signature" };
    }
    if (!signatureValid) {
      return { ok: false, reason: "invalid_signature" };
    }

    let claims: LicenseClaims;
    try {
      claims = decodeJwt<LicenseClaims>(token);
    } catch {
      return { ok: false, reason: "invalid_signature" };
    }

    const { licenseId, licenseeName, nbf, exp, products } = claims;
    if (
      typeof licenseId !== "string" ||
      typeof licenseeName !== "string" ||
      typeof nbf !== "number" ||
      typeof exp !== "number"
    ) {
      return { ok: false, reason: "invalid_signature" };
    }

    if (!Array.isArray(products) || !products.every((p) => typeof p === "string") || !products.includes("knowhow")) {
      return { ok: false, reason: "invalid_signature" };
    }

    const notBefore = new Date(nbf * 1000);
    const notAfter = new Date(exp * 1000);
    const nowMs = now.getTime();

    // A not-yet-valid token isn't usefully described as "expired" — the
    // LicenseValidator contract only names invalid_signature/expired, so
    // "now < notBefore" maps to invalid_signature (spec-licensing.md's
    // LicenseValidator contract doesn't carve out a third case for it).
    if (nowMs < notBefore.getTime()) {
      return { ok: false, reason: "invalid_signature" };
    }
    // RFC 7519 §4.1.4: "on or after which the JWT MUST NOT be accepted" —
    // inclusive, unlike nbf's exclusive "MUST be after or equal to" above
    // (that asymmetry is deliberate, not a typo: nbf's boundary instant is
    // the first valid instant, exp's boundary instant is the first invalid
    // one).
    if (nowMs >= notAfter.getTime()) {
      return { ok: false, reason: "expired", notAfter };
    }

    return {
      ok: true,
      license: { licenseId, licenseeName, notBefore, notAfter, keyVersion: kid },
    };
  }
}
