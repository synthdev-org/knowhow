// Driven port (architecture rule 3). Same judgment call `password-hasher.ts`
// already documents for this module's other crypto seams: a real second
// implementation is plausible (a KMS-backed cipher later, for instance), so
// this earns a port/adapter pair rather than accounts/app calling
// `node:crypto` directly. Production wiring (adapters/crypto/
// oidc-client-secret-cipher.ts) supplies an AES-256-GCM adapter — see
// spec-sso.md "Client secret handling."
//
// Named generically (`ClientSecretCipher`, not `OidcClientSecretCipher`) at
// the port level, matching this file's naming convention (`PasswordHasher`,
// not `AccountsPasswordHasher`) — the concrete adapter class is named
// `OidcClientSecretCipher` per plan-sso-delivery.md's own naming, since it is
// keyed/configured specifically for the one secret this phase encrypts
// today; the port itself carries no OIDC-specific vocabulary so a future
// second symmetric-secret use inside accounts/ (if one ever appears) could
// reuse it without a rename.

export interface ClientSecretCipher {
  /** Returns the combined nonce+ciphertext+auth-tag as one opaque `Buffer`,
   *  suitable for storing directly in a `BYTEA` column
   *  (`accounts.oidc_config.client_secret_ciphertext`). */
  encrypt(plaintext: string): Buffer;

  /** Inverse of {@link encrypt}. Throws on a tampered/corrupt ciphertext —
   *  GCM's authentication tag check fails closed, never returns garbage
   *  plaintext (spec-sso.md "Client secret handling"). */
  decrypt(ciphertext: Buffer): string;
}
