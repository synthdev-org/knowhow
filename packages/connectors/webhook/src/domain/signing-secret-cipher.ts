// Driven port (architecture rule 3). Mirrors
// packages/accounts/src/domain/client-secret-cipher.ts structurally — same
// judgment call that file's own header comment documents: a real second
// implementation (a KMS-backed cipher later) is plausible, so this earns a
// port/adapter pair rather than app/ calling node:crypto directly. Production
// wiring (adapters/crypto/webhook-signing-secret-cipher.ts) supplies an
// AES-256-GCM adapter — see docs/plans/plan-webhook-completion.md Phase 2.
//
// Named generically (`SigningSecretCipher`, not `WebhookSigningSecretCipher`)
// at the port level, matching `ClientSecretCipher`'s own naming convention —
// the concrete adapter class carries the specific name since it is keyed/
// configured specifically for this one secret.

export interface SigningSecretCipher {
  /** Returns the combined nonce+ciphertext+auth-tag as one opaque `Buffer`,
   *  suitable for storing directly in a `BYTEA` column
   *  (`webhook_container.signing_secret_ciphertext`). */
  encrypt(plaintext: string): Buffer;

  /** Inverse of {@link encrypt}. Throws on a tampered/corrupt ciphertext —
   *  GCM's authentication tag check fails closed, never returns garbage
   *  plaintext (mirrors ClientSecretCipher's own contract). */
  decrypt(ciphertext: Buffer): string;
}
