// Driven port (architecture rule 3). Mirrors packages/connectors/webhook/src/
// domain/signing-secret-cipher.ts structurally — same judgment call that
// file's own header comment documents: a real second implementation (a
// KMS-backed cipher later) is plausible, so this earns a port/adapter pair
// rather than app/ calling node:crypto directly. Production wiring
// (adapters/crypto/wiki-confluence-export-credential-cipher.ts) supplies an
// AES-256-GCM adapter — see docs/plans/plan-complete-wiki.md Phase 4.
//
// Named generically (`ConfluenceExportCredentialCipher`, not
// `WikiConfluenceExportCredentialCipher`) at the port level, matching
// `SigningSecretCipher`'s own naming convention — the concrete adapter class
// carries the specific name since it is keyed/configured specifically for
// this one secret.

export interface ConfluenceExportCredentialCipher {
  /** Returns the combined nonce+ciphertext+auth-tag as one opaque `Buffer`,
   *  suitable for storing directly in a `BYTEA` column
   *  (`wiki.confluence_export_config.api_token_ciphertext`). */
  encrypt(plaintext: string): Buffer;

  /** Inverse of {@link encrypt}. Throws on a tampered/corrupt ciphertext —
   *  GCM's authentication tag check fails closed, never returns garbage
   *  plaintext (mirrors SigningSecretCipher's own contract). */
  decrypt(ciphertext: Buffer): string;
}
