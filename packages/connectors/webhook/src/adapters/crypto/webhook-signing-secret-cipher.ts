// Production `SigningSecretCipher` (architecture rule 3). Thin wrapper over
// `@knowhow/crypto`'s shared AES-256-GCM buffer cipher — see that package's
// own header comment for why the mechanism is shared while this class still
// owns its own key-length validation/error message and satisfies its own
// module-owned port (mirrors packages/accounts/src/adapters/crypto/
// oidc-client-secret-cipher.ts's identical structure for that reason).
//
// Wire format: `nonce (12 bytes) || ciphertext || authTag (16 bytes)`, one
// `Buffer` — see `@knowhow/crypto`'s own doc comment for the full reasoning.
//
// Keyed by `CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY`, read and validated
// ONCE at the composition root (apps/server/src/config/connectors-webhook.
// config.ts) and passed in here as a constructor argument — this adapter
// never reads process.env itself (architecture rule 13). A SECOND
// deployment-wide, un-rotatable key alongside ACCOUNTS_OIDC_ENCRYPTION_KEY —
// same pre-existing rotation gap that key already carries (plan-webhook-
// completion.md Phase 2 Assumptions), not a new one this file introduces.

import { AES_256_GCM_KEY_BYTES, decryptAes256Gcm, encryptAes256Gcm } from "@knowhow/crypto";

import type { SigningSecretCipher } from "../../domain/signing-secret-cipher.js";

/** AES-256 requires a 32-byte key. */
export const WEBHOOK_SIGNING_ENCRYPTION_KEY_BYTES = AES_256_GCM_KEY_BYTES;

export interface WebhookSigningSecretCipherDeps {
  /** Exactly {@link WEBHOOK_SIGNING_ENCRYPTION_KEY_BYTES} bytes — validated
   *  by the composition root's config loader before this class is ever
   *  constructed; this class re-asserts the length defensively rather than
   *  trusting the caller silently. */
  key: Buffer;
}

export class WebhookSigningSecretCipher implements SigningSecretCipher {
  private readonly key: Buffer;

  constructor(deps: WebhookSigningSecretCipherDeps) {
    if (deps.key.length !== WEBHOOK_SIGNING_ENCRYPTION_KEY_BYTES) {
      throw new Error(`WebhookSigningSecretCipher: key must be exactly ${WEBHOOK_SIGNING_ENCRYPTION_KEY_BYTES} bytes, got ${deps.key.length}`);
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
