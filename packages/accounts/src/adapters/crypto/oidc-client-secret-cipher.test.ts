// Unit test for OidcClientSecretCipher's own thin-wrapper behavior — key
// validation and delegation to `@knowhow/crypto`. The underlying AES-256-GCM
// round-trip/tamper/wrong-key/nonce-uniqueness behavior is covered once, in
// packages/crypto/src/aes-256-gcm-buffer-cipher.test.ts (rule-testing rule
// 4/7 — no need to re-exercise a dependency's own already-tested mechanism).

import { describe, expect, it } from "vitest";

import { OIDC_ENCRYPTION_KEY_BYTES, OidcClientSecretCipher } from "./oidc-client-secret-cipher.js";

function key(fill = 1): Buffer {
  return Buffer.alloc(OIDC_ENCRYPTION_KEY_BYTES, fill);
}

describe("OidcClientSecretCipher", () => {
  it("rejects a key of the wrong length at construction", () => {
    expect(() => new OidcClientSecretCipher({ key: Buffer.alloc(16, 1) })).toThrow(/32 bytes/);
  });

  it("round-trips: decrypt(encrypt(plaintext)) === plaintext", () => {
    const cipher = new OidcClientSecretCipher({ key: key() });

    const ciphertext = cipher.encrypt("super-secret-client-secret");

    expect(cipher.decrypt(ciphertext)).toBe("super-secret-client-secret");
  });
});
