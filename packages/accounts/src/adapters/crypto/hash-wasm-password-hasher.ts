// Production `PasswordHasher` (architecture rule 3), backed by `hash-wasm`'s
// argon2id — spec-accounts.md design principle 4 / "Composition root wiring":
// "argon2id, OWASP-recommended default." Parameters below are OWASP's
// argon2id cheat-sheet default (m=19 MiB, t=2, p=1, 32-byte output) —
// https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html.
//
// Uses `outputType: 'encoded'`, hash-wasm's own PHC-string encoding, which
// bakes the salt and all parameters into the single returned string — so
// `verify()` never needs a second stored column to recover them, and
// `argon2Verify` does the constant-time comparison itself rather than this
// adapter re-implementing one.

import { randomBytes } from "node:crypto";

import { argon2id, argon2Verify } from "hash-wasm";

import type { PasswordHasher } from "../../domain/password-hasher.js";

const SALT_BYTES = 16;
const ARGON2ID_PARAMS = {
  iterations: 2,
  parallelism: 1,
  memorySize: 19456, // KiB
  hashLength: 32,
} as const;

export class HashWasmPasswordHasher implements PasswordHasher {
  async hash(plaintext: string): Promise<string> {
    return argon2id({
      password: plaintext,
      salt: randomBytes(SALT_BYTES),
      outputType: "encoded",
      ...ARGON2ID_PARAMS,
    });
  }

  async verify(plaintext: string, hash: string): Promise<boolean> {
    try {
      return await argon2Verify({ password: plaintext, hash });
    } catch {
      // A malformed/garbage stored hash must never throw out of a login
      // path (rule 12 — port calls handled like remote calls) — treat any
      // decode failure as "does not verify," same as a genuine mismatch.
      return false;
    }
  }
}
