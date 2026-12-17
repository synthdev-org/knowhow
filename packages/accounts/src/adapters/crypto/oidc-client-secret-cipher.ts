// Production `ClientSecretCipher` (architecture rule 3). Thin wrapper over
// `@knowhow/crypto`'s shared AES-256-GCM buffer cipher (plan-sso-delivery.md
// Phase 2 Assumptions — "no new dependency... this module's existing
// convention for crypto primitives is the Node stdlib, not a third-party
// package"; the shared package is itself Node-stdlib-only, mirroring
// crypto-secure-token-generator.ts's own `randomBytes` usage) — this class
// owns only its own key-length validation/error message and satisfies its
// own module-owned port, per `@knowhow/crypto`'s own header comment on why
// the mechanism is shared but each module's adapter isn't.
//
// Wire format: `nonce (12 bytes) || ciphertext || authTag (16 bytes)`, one
// `Buffer` — see `@knowhow/crypto`'s own doc comment for the full reasoning
// (spec-sso.md "Client secret handling" is this module's own citation for
// the same format).
//
// Keyed by `ACCOUNTS_OIDC_ENCRYPTION_KEY`, read and validated ONCE at the
// composition root (apps/server/src/config/accounts.config.ts) and passed in
// here as a constructor argument — this adapter never reads
// `process.env` itself, matching this repo's config-namespace-isolation rule
// (architecture rule 13).

import { AES_256_GCM_KEY_BYTES, decryptAes256Gcm, encryptAes256Gcm } from "@knowhow/crypto";

import type { ClientSecretCipher } from "../../domain/client-secret-cipher.js";

/** AES-256 requires a 32-byte key. */
export const OIDC_ENCRYPTION_KEY_BYTES = AES_256_GCM_KEY_BYTES;

export interface OidcClientSecretCipherDeps {
  /** Exactly {@link OIDC_ENCRYPTION_KEY_BYTES} bytes — validated by the
   *  composition root's config loader before this class is ever
   *  constructed; this class re-asserts the length defensively rather than
   *  trusting the caller silently. */
  key: Buffer;
}

export class OidcClientSecretCipher implements ClientSecretCipher {
  private readonly key: Buffer;

  constructor(deps: OidcClientSecretCipherDeps) {
    if (deps.key.length !== OIDC_ENCRYPTION_KEY_BYTES) {
      throw new Error(`OidcClientSecretCipher: key must be exactly ${OIDC_ENCRYPTION_KEY_BYTES} bytes, got ${deps.key.length}`);
    }
    this.key = deps.key;
  }

  encrypt(plaintext: string): Buffer {
    return encryptAes256Gcm(this.key, plaintext);
  }

  decrypt(combined: Buffer): string {
    return decryptAes256Gcm(this.key, combined);
  }
}
