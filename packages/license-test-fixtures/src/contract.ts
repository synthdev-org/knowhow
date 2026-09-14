// The shared license-validator contract-test suite (plan-knowhow-phase-3.md,
// "Own internal license check (PL6, defense-in-depth)"): a reusable
// describe/it block, invoked from inside ANY validator implementation's own
// test file, asserting that implementation's accept/reject decision for
// each of tokens.ts's four fixtures.
//
// What this suite deliberately does NOT assert: the exact `reason` string,
// `notAfter`, `license` payload, or any other field beyond `ok`. Per
// spec-tier1-sso-extraction-port.md and ADR 0009's PL6, the ONE thing that
// must be byte-for-byte identical between `packages/licensing`'s
// `JwtLicenseValidator` and `knowhow-enterprise`'s independent, separately
// implemented copy is the accept/reject decision for the same fixture —
// everything else is implementation detail the two are explicitly allowed
// to diverge on (that divergence is what makes them independent
// implementations rather than one shared code path wearing two names,
// which would defeat the defense-in-depth this suite exists to protect).

import { describe, expect, it } from "vitest";

import { EXPIRED_LICENSE_TOKEN, FIXTURES_REFERENCE_NOW, MALFORMED_LICENSE_TOKEN, VALID_LICENSE_TOKEN, WRONG_KEY_LICENSE_TOKEN } from "./tokens.js";

/**
 * The minimal shape ANY `LicenseValidator`-equivalent's `verify` result must
 * satisfy for this suite to run against it. Deliberately narrower than
 * `packages/licensing`'s own `JwtLicenseValidator.verify` return type
 * (`{ok:true, license: License} | {ok:false, reason:"invalid_signature"} |
 * {ok:false, reason:"expired", notAfter: Date}`) — this suite only reads
 * `ok`, so any implementation whose result carries that discriminant plus
 * arbitrary extra fields (a full `License` on success, a `reason` string on
 * failure, or fields specific to a completely different implementation)
 * satisfies this type structurally without any adapter code.
 */
export type LicenseValidatorContractResult = { ok: true } | { ok: false; reason?: string };

/**
 * The minimal callable shape this suite invokes: given a token and a fixed
 * "now", produce an accept/reject decision. Wrap a real validator's own
 * `verify` method in a lambda matching this signature — e.g.:
 *
 * ```ts
 * runLicenseValidatorContractTests((token, now) => new JwtLicenseValidator(TEST_KEYS).verify(token, now));
 * ```
 */
export type LicenseValidatorVerifyFn = (token: string, now: Date) => LicenseValidatorContractResult;

/**
 * Invoke from inside a validator implementation's own test file (nested
 * inside that file's own `describe`, alongside its own test coverage — this
 * suite is additive, never a replacement for an implementation's own unit
 * tests). Requires the validator's known-key set to include
 * `TEST_ONLY_LICENSE_SIGNING_KEY_ID` →
 * `TEST_ONLY_LICENSE_SIGNING_KEY_PUBLIC_PEM` (see keys.ts) — without that,
 * every fixture here (including the ones that SHOULD be accepted) will be
 * correctly rejected as coming from an unrecognized signer, which is not
 * this suite's failure mode to diagnose.
 */
export function runLicenseValidatorContractTests(verify: LicenseValidatorVerifyFn): void {
  describe("license-validator contract (shared @knowhow/license-test-fixtures)", () => {
    it("accepts the valid, currently-not-expired fixture", () => {
      const result = verify(VALID_LICENSE_TOKEN, FIXTURES_REFERENCE_NOW);
      expect(result.ok).toBe(true);
    });

    it("rejects the expired fixture", () => {
      const result = verify(EXPIRED_LICENSE_TOKEN, FIXTURES_REFERENCE_NOW);
      expect(result.ok).toBe(false);
    });

    it("rejects the malformed fixture", () => {
      const result = verify(MALFORMED_LICENSE_TOKEN, FIXTURES_REFERENCE_NOW);
      expect(result.ok).toBe(false);
    });

    it("rejects the wrong-key fixture (correct kid, untrusted signature)", () => {
      const result = verify(WRONG_KEY_LICENSE_TOKEN, FIXTURES_REFERENCE_NOW);
      expect(result.ok).toBe(false);
    });
  });
}
