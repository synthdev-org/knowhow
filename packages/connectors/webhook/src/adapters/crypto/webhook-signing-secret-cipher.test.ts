// Unit test for WebhookSigningSecretCipher's own thin-wrapper behavior — key
// validation and delegation to `@knowhow/crypto`. The underlying AES-256-GCM
// round-trip/tamper/wrong-key/nonce-uniqueness behavior is covered once, in
// packages/crypto/src/aes-256-gcm-buffer-cipher.test.ts (rule-testing rule
// 4/7 — no need to re-exercise a dependency's own already-tested mechanism;
// mirrors packages/accounts/src/adapters/crypto/oidc-client-secret-cipher
// .test.ts's identical trim for the same reason).

import { describe, expect, it } from "vitest";

import { WEBHOOK_SIGNING_ENCRYPTION_KEY_BYTES, WebhookSigningSecretCipher } from "./webhook-signing-secret-cipher.js";

function key(fill = 1): Buffer {
  return Buffer.alloc(WEBHOOK_SIGNING_ENCRYPTION_KEY_BYTES, fill);
}

describe("WebhookSigningSecretCipher", () => {
  it("rejects a key of the wrong length at construction", () => {
    expect(() => new WebhookSigningSecretCipher({ key: Buffer.alloc(16, 1) })).toThrow(/32 bytes/);
  });

  it("round-trips: decrypt(encrypt(plaintext)) === plaintext", () => {
    const cipher = new WebhookSigningSecretCipher({ key: key() });

    const ciphertext = cipher.encrypt("super-secret-signing-secret");

    expect(cipher.decrypt(ciphertext)).toBe("super-secret-signing-secret");
  });
});
