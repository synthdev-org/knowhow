// Driven port composed by `SelfHostedTokenSource` only, via `RefreshLicenseState`
// (spec-licensing.md Ports). `JwtLicenseValidator` (adapters/jwt/) is the sole
// implementation — Ed25519 verification via `jose` against a build-time
// embedded public key set, keyed by `keyVersion`, including the key-compromise
// revocation check (Decision 1's "Key compromise is a distinct case").

import type { License } from "./license.js";

/**
 * IMPLEMENTATION NOTE (widened past spec-licensing.md's literal Ports block):
 * the spec's `{ ok: false; reason: 'invalid_signature' | 'expired' }` union
 * carries no timestamp, but Decision 3's dating rule requires the caller
 * (`RefreshLicenseState`) to record `notValidSince` as the token's own
 * `notAfter` for the `expired` reason — "not at the moment the expiry was
 * observed." The `expired` branch below therefore carries `notAfter` so that
 * value is available without re-parsing the token. Deliberate, narrow
 * widening of a spec block explicitly left at "decides nothing above port
 * level" (spec-licensing.md's own framing) — not a reversal of anything
 * decided.
 */
export interface LicenseValidator {
  verify(
    token: string,
    now: Date,
  ): { ok: true; license: License } | { ok: false; reason: "invalid_signature" } | { ok: false; reason: "expired"; notAfter: Date };
}
