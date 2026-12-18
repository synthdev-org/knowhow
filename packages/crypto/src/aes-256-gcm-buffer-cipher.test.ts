// Unit tests for the shared AES-256-GCM buffer cipher (rule-testing rule 4 —
// no fakes needed; node:crypto IS the boundary this wraps, exercised
// directly). Covers the round-trip/tamper/wrong-key/nonce-uniqueness
// behavior ONCE for both consumers (packages/accounts's
// OidcClientSecretCipher, packages/connectors/webhook's
// WebhookSigningSecretCipher) — each consumer's own test file only covers
// what's specific to its own thin wrapper (its own constructor validation
// and error message), not this shared mechanism again.

import { describe, expect, it } from "vitest";

import { AES_256_GCM_KEY_BYTES, decryptAes256Gcm, encryptAes256Gcm } from "./aes-256-gcm-buffer-cipher.js";

function key(fill = 1): Buffer {
  return Buffer.alloc(AES_256_GCM_KEY_BYTES, fill);
}

describe("encryptAes256Gcm / decryptAes256Gcm", () => {
  it("round-trips: decrypt(encrypt(plaintext)) === plaintext", () => {
    const ciphertext = encryptAes256Gcm(key(), "super-secret-value");

    expect(decryptAes256Gcm(key(), ciphertext)).toBe("super-secret-value");
  });

  it("produces a DIFFERENT ciphertext for the same plaintext on each call — a fresh random nonce per encryption", () => {
    const first = encryptAes256Gcm(key(), "same-plaintext");
    const second = encryptAes256Gcm(key(), "same-plaintext");

    expect(first.equals(second)).toBe(false);
    // Both still decrypt correctly regardless of which nonce they carry.
    expect(decryptAes256Gcm(key(), first)).toBe("same-plaintext");
    expect(decryptAes256Gcm(key(), second)).toBe("same-plaintext");
  });

  it("fails closed (throws) on a tampered ciphertext — a single flipped byte fails the GCM auth-tag check, never returns garbage plaintext", () => {
    const ciphertext = encryptAes256Gcm(key(), "super-secret-value");

    const tampered = Buffer.from(ciphertext);
    // Flip one byte well inside the ciphertext region (past the 12-byte
    // nonce prefix), not the nonce or auth-tag boundary bytes themselves —
    // any byte in the ciphertext body invalidates the auth tag.
    tampered[15] = tampered[15]! ^ 0xff;

    expect(() => decryptAes256Gcm(key(), tampered)).toThrow();
  });

  it("throws (fails closed) on a tampered auth tag", () => {
    const ciphertext = encryptAes256Gcm(key(), "super-secret-value");

    const tampered = Buffer.from(ciphertext);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;

    expect(() => decryptAes256Gcm(key(), tampered)).toThrow();
  });

  it("fails to decrypt under a different key than the one used to encrypt", () => {
    const ciphertext = encryptAes256Gcm(key(1), "super-secret-value");

    expect(() => decryptAes256Gcm(key(2), ciphertext)).toThrow();
  });

  it("throws on a ciphertext too short to contain a nonce and auth tag", () => {
    expect(() => decryptAes256Gcm(key(), Buffer.alloc(4))).toThrow(/too short/);
  });

  it("opens with the same additional authenticated data and fails with different or missing data", () => {
    const aad = Buffer.from("tenant\0record\0kind");
    const ciphertext = encryptAes256Gcm(key(), "v", aad);

    expect(decryptAes256Gcm(key(), ciphertext, aad)).toBe("v");
    expect(() => decryptAes256Gcm(key(), ciphertext, Buffer.from("other"))).toThrow();
    expect(() => decryptAes256Gcm(key(), ciphertext)).toThrow();
  });

  it("keeps the original format when no additional data is given (older rows still open)", () => {
    expect(() => decryptAes256Gcm(key(), encryptAes256Gcm(key(), "v"), Buffer.from("x"))).toThrow();
    expect(decryptAes256Gcm(key(), encryptAes256Gcm(key(), "v"))).toBe("v");
  });
});
