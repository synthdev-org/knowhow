// Production `ConfluenceExportCredentialCipher` (architecture rule 3). Thin
// wrapper over `@knowhow/crypto`'s shared AES-256-GCM buffer cipher — see
// that package's own header comment for why the mechanism is shared while
// this class still owns its own key-length validation/error message and
// satisfies its own module-owned port (mirrors packages/connectors/webhook/
// src/adapters/crypto/webhook-signing-secret-cipher.ts's identical structure
// for that reason).
//
// Wire format: `nonce (12 bytes) || ciphertext || authTag (16 bytes)`, one
// `Buffer` — see `@knowhow/crypto`'s own doc comment for the full reasoning.
//
// Keyed by `WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY`, read and validated ONCE
// at the composition root (apps/server/src/config/wiki.config.ts) and passed
// in here as a constructor argument — this adapter never reads process.env
// itself (architecture rule 13). A separate, deployment-wide, un-rotatable
// key alongside CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY/
// ACCOUNTS_OIDC_ENCRYPTION_KEY — same pre-existing rotation gap those keys
// already carry, not a new one this file introduces (docs/plans/
// plan-complete-wiki.md Phase 4 "Security review").

import { AES_256_GCM_KEY_BYTES, decryptAes256Gcm, encryptAes256Gcm } from "@knowhow/crypto";

import type { ConfluenceExportCredentialCipher } from "../../domain/confluence-export-credential-cipher.js";

/** AES-256 requires a 32-byte key. */
export const WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY_BYTES = AES_256_GCM_KEY_BYTES;

export interface WikiConfluenceExportCredentialCipherDeps {
  /** Exactly {@link WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY_BYTES} bytes —
   *  validated by the composition root's config loader before this class is
   *  ever constructed; this class re-asserts the length defensively rather
   *  than trusting the caller silently. */
  key: Buffer;
}

export class WikiConfluenceExportCredentialCipher implements ConfluenceExportCredentialCipher {
  private readonly key: Buffer;

  constructor(deps: WikiConfluenceExportCredentialCipherDeps) {
    if (deps.key.length !== WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY_BYTES) {
      throw new Error(`WikiConfluenceExportCredentialCipher: key must be exactly ${WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY_BYTES} bytes, got ${deps.key.length}`);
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
