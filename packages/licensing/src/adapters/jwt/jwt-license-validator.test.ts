import { generateKeyPairSync, type KeyObject } from "node:crypto";

import { TEST_ONLY_LICENSE_SIGNING_KEY_ID, TEST_ONLY_LICENSE_SIGNING_KEY_PUBLIC_PEM, runLicenseValidatorContractTests } from "@knowhow/license-test-fixtures";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";

import { JwtLicenseValidator, type JwtLicenseValidatorKeys } from "./jwt-license-validator.js";

interface TestKeyPair {
  publicKeyPem: string;
  privateKey: KeyObject;
}

function generateEd25519KeyPair(): TestKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey };
}

interface SignTokenOptions {
  kid: string;
  privateKey: KeyObject;
  licenseId?: string;
  licenseeName?: string;
  notBefore: Date;
  notAfter: Date;
  products?: unknown;
}

async function signToken(options: SignTokenOptions): Promise<string> {
  return new SignJWT({
    licenseId: options.licenseId ?? "license-123",
    licenseeName: options.licenseeName ?? "Acme Corp",
    ...("products" in options ? { products: options.products } : { products: ["knowhow"] }),
  })
    .setProtectedHeader({ alg: "EdDSA", kid: options.kid })
    .setNotBefore(options.notBefore)
    .setExpirationTime(options.notAfter)
    .sign(options.privateKey);
}

const NOW = new Date("2026-08-04T12:00:00Z");
const HOUR_MS = 60 * 60 * 1000;

describe("JwtLicenseValidator", () => {
  it("accepts a correctly signed token within its notBefore/notAfter window", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const notBefore = new Date(NOW.getTime() - HOUR_MS);
    const notAfter = new Date(NOW.getTime() + HOUR_MS);
    const token = await signToken({
      kid: "key-v1",
      privateKey,
      licenseId: "license-abc",
      licenseeName: "Acme Corp",
      notBefore,
      notAfter,
    });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result).toEqual({
      ok: true,
      license: {
        licenseId: "license-abc",
        licenseeName: "Acme Corp",
        notBefore,
        notAfter,
        keyVersion: "key-v1",
      },
    });
  });

  it("reports expired with the token's real notAfter when notAfter is in the past", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const notBefore = new Date(NOW.getTime() - 2 * HOUR_MS);
    const notAfter = new Date(NOW.getTime() - HOUR_MS);
    const token = await signToken({ kid: "key-v1", privateKey, notBefore, notAfter });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result).toEqual({ ok: false, reason: "expired", notAfter });
  });

  it("reports expired at exactly now === notAfter — RFC 7519 §4.1.4's exp boundary is inclusive", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const notBefore = new Date(NOW.getTime() - HOUR_MS);
    const notAfter = NOW;
    const token = await signToken({ kid: "key-v1", privateKey, notBefore, notAfter });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result).toEqual({ ok: false, reason: "expired", notAfter });
  });

  it("accepts a token one millisecond before notAfter — not off-by-one in the other direction", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const notBefore = new Date(NOW.getTime() - HOUR_MS);
    const notAfter = NOW;
    const token = await signToken({ kid: "key-v1", privateKey, notBefore, notAfter });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, new Date(NOW.getTime() - 1000));

    expect(result.ok).toBe(true);
  });

  it("rejects a token whose notBefore is in the future as invalid_signature, not expired", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const notBefore = new Date(NOW.getTime() + HOUR_MS);
    const notAfter = new Date(NOW.getTime() + 2 * HOUR_MS);
    const token = await signToken({ kid: "key-v1", privateKey, notBefore, notAfter });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    // Not-yet-valid is deliberately not "expired" — the port only names
    // invalid_signature/expired, and "expired" would misdescribe a token
    // whose window hasn't started yet.
    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects a token forged with a keypair not present in the key set", async () => {
    const legit = generateEd25519KeyPair();
    const forged = generateEd25519KeyPair();
    // kid claims to be "key-v1" (a real, trusted keyVersion) but the token
    // was actually signed with a different, attacker-controlled private key.
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem: legit.publicKeyPem, revoked: false } };
    const token = await signToken({
      kid: "key-v1",
      privateKey: forged.privateKey,
      notBefore: new Date(NOW.getTime() - HOUR_MS),
      notAfter: new Date(NOW.getTime() + HOUR_MS),
    });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects a token whose kid references a keyVersion not in the key set", async () => {
    const { privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = {};
    const token = await signToken({
      kid: "unknown-key-version",
      privateKey,
      notBefore: new Date(NOW.getTime() - HOUR_MS),
      notAfter: new Date(NOW.getTime() + HOUR_MS),
    });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects a token whose key is revoked even when its notBefore/notAfter window is valid", async () => {
    // Key-compromise acceptance criterion (spec-licensing.md Decision 1):
    // a revoked keyVersion must fail immediately, regardless of the
    // token's own otherwise-valid time window.
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: true } };
    const token = await signToken({
      kid: "key-v1",
      privateKey,
      notBefore: new Date(NOW.getTime() - HOUR_MS),
      notAfter: new Date(NOW.getTime() + HOUR_MS),
    });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects a token with a tampered payload even though the signature bytes are unchanged", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const token = await signToken({
      kid: "key-v1",
      privateKey,
      licenseId: "license-abc",
      notBefore: new Date(NOW.getTime() - HOUR_MS),
      notAfter: new Date(NOW.getTime() + HOUR_MS),
    });

    const [header, payload, signature] = token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString("utf8")), licenseId: "license-stolen" }),
    ).toString("base64url");
    const tamperedToken = `${header}.${tamperedPayload}.${signature}`;

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(tamperedToken, NOW);

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects a malformed token that isn't valid JWS compact serialization", () => {
    const keys: JwtLicenseValidatorKeys = {};
    const validator = new JwtLicenseValidator(keys);

    const result = validator.verify("not-a-jwt", NOW);

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects a token whose products claim doesn't include knowhow", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const token = await signToken({
      kid: "key-v1",
      privateKey,
      notBefore: new Date(NOW.getTime() - HOUR_MS),
      notAfter: new Date(NOW.getTime() + HOUR_MS),
      products: ["kungu"],
    });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects a token whose products claim is omitted entirely", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const token = await signToken({
      kid: "key-v1",
      privateKey,
      notBefore: new Date(NOW.getTime() - HOUR_MS),
      notAfter: new Date(NOW.getTime() + HOUR_MS),
      products: undefined,
    });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("accepts a token whose products claim co-presents knowhow with another product, order-independent", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const token = await signToken({
      kid: "key-v1",
      privateKey,
      notBefore: new Date(NOW.getTime() - HOUR_MS),
      notAfter: new Date(NOW.getTime() + HOUR_MS),
      products: ["kungu", "knowhow"],
    });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result.ok).toBe(true);
  });

  it("rejects a token whose products claim is present but empty", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const token = await signToken({
      kid: "key-v1",
      privateKey,
      notBefore: new Date(NOW.getTime() - HOUR_MS),
      notAfter: new Date(NOW.getTime() + HOUR_MS),
      products: [],
    });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects a token whose products claim has a case mismatch — no case-insensitive matching", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const token = await signToken({
      kid: "key-v1",
      privateKey,
      notBefore: new Date(NOW.getTime() - HOUR_MS),
      notAfter: new Date(NOW.getTime() + HOUR_MS),
      products: ["KNOWHOW"],
    });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects a token whose products claim has a non-string entry alongside a valid one", async () => {
    const { publicKeyPem, privateKey } = generateEd25519KeyPair();
    const keys: JwtLicenseValidatorKeys = { "key-v1": { publicKeyPem, revoked: false } };
    const token = await signToken({
      kid: "key-v1",
      privateKey,
      notBefore: new Date(NOW.getTime() - HOUR_MS),
      notAfter: new Date(NOW.getTime() + HOUR_MS),
      products: [123, "knowhow"],
    });

    const validator = new JwtLicenseValidator(keys);
    const result = validator.verify(token, NOW);

    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  // Shared, published contract-test suite (plan-knowhow-phase-3.md, "Own
  // internal license check (PL6, defense-in-depth)"): the same
  // valid/expired/malformed/wrong-key fixtures this suite feeds into
  // knowhow-enterprise's own independent copy must also produce the correct
  // accept/reject decision here, guarding against the two implementations
  // silently drifting apart. Additive to this file's own coverage above,
  // never a replacement for it.
  const contractTestKeys: JwtLicenseValidatorKeys = {
    [TEST_ONLY_LICENSE_SIGNING_KEY_ID]: { publicKeyPem: TEST_ONLY_LICENSE_SIGNING_KEY_PUBLIC_PEM, revoked: false },
  };
  runLicenseValidatorContractTests((token, now) => new JwtLicenseValidator(contractTestKeys).verify(token, now));
});
