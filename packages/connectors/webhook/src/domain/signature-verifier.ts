// Pure domain function (architecture rule 4 — no I/O, no imports of the
// cipher/adapter) implementing docs/plans/plan-webhook-completion.md Phase
// 2's decided Stripe-style HMAC scheme: HMAC-SHA256 over
// `"{unix_timestamp}.{rawBody}"`, hex digest; header carries
// `t=<unix_ts>,v1=<hex>`.

import { createHmac, timingSafeEqual } from "node:crypto";

/** The three rejection reasons this phase's `422` response taxonomy carries
 *  (spec's decided HMAC-failure status code — `422`, not `401`, since
 *  verification only ever runs after a token has already resolved). Also the
 *  label set for `connectors_webhook_signature_failures_total{reason}`. */
export type SignatureVerificationReason = "signature_missing" | "signature_invalid" | "signature_stale";

export type SignatureVerificationOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: SignatureVerificationReason };

/** `t=<digits>,v1=<hex>` — case-insensitive on the hex digest only (the
 *  timestamp is always plain decimal digits); the `t=`/`v1=` literal tokens
 *  are matched case-sensitively, deliberately not `/i`-flagged as a whole,
 *  since Stripe-style header parsing never accepts a miscased prefix. */
const SIGNATURE_HEADER_PATTERN = /^t=(\d+),v1=([0-9a-fA-F]+)$/;

/**
 * Verifies a Stripe-style webhook signature header against `rawBody`.
 *
 * - Absent/empty header -> `signature_missing`.
 * - Present but not `t=<ts>,v1=<hex>` shaped (or an unparseable/oversized
 *   timestamp) -> `signature_invalid`.
 * - Shaped correctly but `|now - ts| > toleranceSeconds` -> `signature_stale`
 *   (checked BEFORE the HMAC comparison — a stale-but-otherwise-valid
 *   signature is `signature_stale`, not `signature_invalid`, so operators can
 *   tell a replay-window problem from a wrong-secret/tampered-body one).
 * - Otherwise recomputes HMAC-SHA256 over `` `${ts}.${rawBody}` `` (the
 *   ORIGINAL, unparsed timestamp digits — not a reformatted number) using
 *   `secret`, and compares against the header's hex digest via
 *   `crypto.timingSafeEqual` (never `===` — a timing side-channel would leak
 *   the correct digest byte-by-byte). Any length mismatch or inequality ->
 *   `signature_invalid`.
 *
 * Exactly-at-the-boundary tolerance passes (`|now - ts| === toleranceSeconds`
 * is within tolerance); one second over fails.
 */
export function verifyWebhookSignature(
  secret: string,
  headerValue: string | undefined,
  rawBody: string,
  toleranceSeconds: number,
  now: Date,
): SignatureVerificationOutcome {
  if (headerValue === undefined || headerValue.length === 0) {
    return { ok: false, reason: "signature_missing" };
  }

  const match = SIGNATURE_HEADER_PATTERN.exec(headerValue);
  if (!match) {
    return { ok: false, reason: "signature_invalid" };
  }

  const [, timestampRaw, hexDigest] = match;
  const timestampSeconds = Number(timestampRaw);
  if (!Number.isSafeInteger(timestampSeconds)) {
    return { ok: false, reason: "signature_invalid" };
  }

  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
    return { ok: false, reason: "signature_stale" };
  }

  const expectedHex = createHmac("sha256", secret).update(`${timestampRaw}.${rawBody}`).digest("hex");
  const expected = Buffer.from(expectedHex, "hex");
  const actual = Buffer.from((hexDigest ?? "").toLowerCase(), "hex");

  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: "signature_invalid" };
  }

  return { ok: true };
}
