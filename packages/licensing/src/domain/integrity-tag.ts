// Decision 3's 2026-08-04 anti-tamper mechanism: a state-integrity tag over
// `licensing.deployment_state`'s not-valid columns, so a direct SQL edit to
// that row is detectable ("Persisted state is now tamper-evident"). Pure
// arithmetic over plain data (Testing implications: "no fakes needed at
// all") — HMAC-SHA256, keyed by a build-time secret (Composition root
// wiring) never stored alongside the row it protects.

import { createHmac, timingSafeEqual } from "node:crypto";

export interface IntegrityTagInput {
  licenseId: string | null;
  notValidSince: Date | null;
  notValidReason: string | null;
}

function canonicalize(input: IntegrityTagInput): string {
  return JSON.stringify([input.licenseId, input.notValidSince === null ? null : input.notValidSince.toISOString(), input.notValidReason]);
}

export function computeIntegrityTag(input: IntegrityTagInput, secret: string): string {
  return createHmac("sha256", secret).update(canonicalize(input)).digest("hex");
}

/** Constant-time comparison (never `===` on secrets/tags) — a timing side
 *  channel here would leak the correct tag one byte at a time. */
export function verifyIntegrityTag(input: IntegrityTagInput, secret: string, tag: string): boolean {
  const expected = Buffer.from(computeIntegrityTag(input, secret), "hex");
  let actual: Buffer;
  try {
    actual = Buffer.from(tag, "hex");
  } catch {
    return false;
  }
  if (expected.length !== actual.length) {
    return false;
  }
  return timingSafeEqual(expected, actual);
}
