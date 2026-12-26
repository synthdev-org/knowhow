import { createHmac, randomBytes } from "node:crypto";

/** Per-process random key: hashes correlate within one run but cannot be confirmed by hashing guessed emails. */
const LOG_HASH_KEY = randomBytes(32);

function shortHash(value: string): string {
  return createHmac("sha256", LOG_HASH_KEY).update(value).digest("hex").slice(0, 12);
}

/** Log-safe form of a rate-limit bucket key: keys carrying an email are replaced by a short hash (PII), others pass through. */
export function logSafeKey(key: string): string {
  return key.includes("email:") ? shortHash(key) : key;
}

/** Short keyed-hash prefix of a PII value (e.g. an email) so log lines can still correlate attempts without storing it. */
export function hashForLog(value: string): string {
  return shortHash(value);
}
