// Shared low-level AES-256-GCM buffer cipher (architecture.md "Apply DDD/
// hexagonal — don't cargo-cult it": "skip ceremony for ... a plain function
// with ... no plausible second [backing technology]" — this is exactly that
// case, so it's a plain function pair, not a port/adapter of its own).
// Extracted out of packages/accounts/src/adapters/crypto/
// oidc-client-secret-cipher.ts and packages/connectors/webhook/src/adapters/
// crypto/webhook-signing-secret-cipher.ts, which were byte-for-byte
// identical implementations of this same wire format — each module still
// owns its own domain port (`ClientSecretCipher`/`SigningSecretCipher`) and
// its own thin adapter class satisfying it (its own key-length validation,
// its own error messages), per rule 11 (one module, one data owner): only
// the mechanical AES-256-GCM operation is shared here, never the
// module-owned secret itself or which column it's stored in.
//
// Wire format: `nonce (12 bytes) || ciphertext || authTag (16 bytes)`, one
// `Buffer` — random 96-bit (12-byte) nonce PER ENCRYPTION, stored alongside
// the ciphertext rather than derived, since GCM's security property requires
// never reusing a (key, nonce) pair.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
/** AES-256 requires a 32-byte key. */
export const AES_256_GCM_KEY_BYTES = 32;
/** GCM's recommended nonce size — 96 bits. */
const NONCE_BYTES = 12;
/** GCM's standard authentication-tag size. */
const AUTH_TAG_BYTES = 16;

/** `key` must be exactly {@link AES_256_GCM_KEY_BYTES} bytes — callers
 *  validate this themselves (with their own error message) before calling,
 *  same discipline the two original call sites already followed. */
export function encryptAes256Gcm(key: Buffer, plaintext: string, aad?: Buffer): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce);
  // Optional additional authenticated data binds the ciphertext to a context (not stored; the opener must supply the same).
  // Omitted = the original format byte for byte, so existing callers and stored rows are unaffected.
  if (aad !== undefined) cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([nonce, ciphertext, authTag]);
}

/** Inverse of {@link encryptAes256Gcm}. Throws on a ciphertext too short to
 *  contain a nonce and auth tag, or on a tampered/corrupt ciphertext — GCM's
 *  authentication tag check fails closed, never returns garbage plaintext. */
export function decryptAes256Gcm(key: Buffer, combined: Buffer, aad?: Buffer): string {
  if (combined.length < NONCE_BYTES + AUTH_TAG_BYTES) {
    throw new Error("decryptAes256Gcm: ciphertext too short to contain a nonce and auth tag");
  }
  const nonce = combined.subarray(0, NONCE_BYTES);
  const authTag = combined.subarray(combined.length - AUTH_TAG_BYTES);
  const ciphertext = combined.subarray(NONCE_BYTES, combined.length - AUTH_TAG_BYTES);

  const decipher = createDecipheriv(ALGORITHM, key, nonce);
  if (aad !== undefined) decipher.setAAD(aad);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString("utf8");
}
