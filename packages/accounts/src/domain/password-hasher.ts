// Driven port (architecture rule 3). Per design principle 3: infrastructure
// seam over the hashing algorithm — a real second implementation is
// plausible (argon2id today, a different KDF later), so this earns a
// port/adapter pair unlike, e.g., the repositories above. Production wiring
// (a later phase) supplies an argon2id adapter under adapters/crypto/
// (spec-accounts.md "Composition root wiring" — OWASP-recommended default).

export interface PasswordHasher {
  hash(plaintext: string): Promise<string>;
  verify(plaintext: string, hash: string): Promise<boolean>;
}
