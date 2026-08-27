// Unit test for WikiConfluenceExportCredentialCipher's own thin-wrapper
// behavior — key validation and delegation to `@knowhow/crypto`. The
// underlying AES-256-GCM round-trip/tamper/wrong-key/nonce-uniqueness
// behavior is covered once, in
// packages/crypto/src/aes-256-gcm-buffer-cipher.test.ts (rule-testing rule
// 4/7 — no need to re-exercise a dependency's own already-tested mechanism;
// mirrors packages/connectors/webhook/src/adapters/crypto/
// webhook-signing-secret-cipher.test.ts's identical trim for the same
// reason).

import { describe, expect, it } from "vitest";

import { WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY_BYTES, WikiConfluenceExportCredentialCipher } from "./wiki-confluence-export-credential-cipher.js";

function key(fill = 1): Buffer {
  return Buffer.alloc(WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY_BYTES, fill);
}

describe("WikiConfluenceExportCredentialCipher", () => {
  it("rejects a key of the wrong length at construction", () => {
    expect(() => new WikiConfluenceExportCredentialCipher({ key: Buffer.alloc(16, 1) })).toThrow(/32 bytes/);
  });

  it("round-trips: decrypt(encrypt(plaintext)) === plaintext", () => {
    const cipher = new WikiConfluenceExportCredentialCipher({ key: key() });

    const ciphertext = cipher.encrypt("super-secret-confluence-api-token");

    expect(cipher.decrypt(ciphertext)).toBe("super-secret-confluence-api-token");
  });
});
