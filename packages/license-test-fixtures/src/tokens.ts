// Pre-signed, deterministic license-JWT fixtures. These are literal,
// committed strings — never computed with `Date.now()`/`Math.random()` at
// module load time (this file's own rule: a shared, published fixture
// package must produce byte-identical fixtures on every import, in every
// environment, forever). Each was produced exactly once, offline, by
// signing fixed claims with `TEST_ONLY_LICENSE_SIGNING_KEY_ID`'s private
// key (see keys.ts) via the same EdDSA/Ed25519 construction
// `packages/licensing`'s `JwtLicenseValidator` verifies — `generate.ts` in
// this package exposes the reusable, on-demand version of that same signing
// step (never invoked automatically), so a future fixture can be minted the
// same way without hand-crafting a token by hand.
//
// All time-bearing fixtures are anchored to FIXTURES_REFERENCE_NOW, an
// arbitrary fixed instant with no relation to the real calendar date this
// package happens to be imported on — `runLicenseValidatorContractTests`
// (contract.ts) always verifies against this exact `now`, never
// `new Date()`, so the pass/fail outcome of every fixture is fixed for the
// lifetime of this package version.

/** The fixed `now` every fixture below is defined relative to. Pass this
 *  exact value as a `LicenseValidator.verify(token, now)` call's `now`
 *  argument when using these fixtures directly outside
 *  `runLicenseValidatorContractTests`. */
export const FIXTURES_REFERENCE_NOW = new Date("2026-06-01T00:00:00.000Z");

/** A currently-valid, not-yet-expired license token: `nbf` = 2026-01-01,
 *  `exp` = 2030-01-01 (both relative to FIXTURES_REFERENCE_NOW), `products`
 *  includes `"knowhow"`. Signed by `TEST_ONLY_LICENSE_SIGNING_KEY_ID`.
 *  A correct validator MUST accept this fixture (`ok: true`). */
export const VALID_LICENSE_TOKEN =
  "eyJhbGciOiJFZERTQSIsImtpZCI6InRlc3Qtb25seS1saWNlbnNlLXNpZ25pbmcta2V5LXYxIiwidHlwIjoiSldUIn0" +
  ".eyJsaWNlbnNlSWQiOiJ0ZXN0LW9ubHktbGljZW5zZS12YWxpZCIsImxpY2Vuc2VlTmFtZSI6IlRlc3QgRml4dHVyZXMgQ28iLCJuYmYiOjE3NjcyMjU2MDAsImV4cCI6MTg5MzQ1NjAwMCwicHJvZHVjdHMiOlsia25vd2hvdyJdfQ" +
  ".wZFFE8-yXr2rC_5LXNOmtwnH07y7lZB6FvTLJ8xZFj4oDPZsfqMw21IZ10HdUe1qDSCfw-ZxRH27nNFKnJRjCg";

/** An expired license token: `nbf` = 2020-01-01, `exp` = 2021-01-01 — both
 *  in the past relative to FIXTURES_REFERENCE_NOW. Correctly signed by
 *  `TEST_ONLY_LICENSE_SIGNING_KEY_ID`; the ONLY thing wrong with this token
 *  is its time window. A correct validator MUST reject this fixture
 *  (`ok: false`). */
export const EXPIRED_LICENSE_TOKEN =
  "eyJhbGciOiJFZERTQSIsImtpZCI6InRlc3Qtb25seS1saWNlbnNlLXNpZ25pbmcta2V5LXYxIiwidHlwIjoiSldUIn0" +
  ".eyJsaWNlbnNlSWQiOiJ0ZXN0LW9ubHktbGljZW5zZS1leHBpcmVkIiwibGljZW5zZWVOYW1lIjoiVGVzdCBGaXh0dXJlcyBDbyIsIm5iZiI6MTU3NzgzNjgwMCwiZXhwIjoxNjA5NDU5MjAwLCJwcm9kdWN0cyI6WyJrbm93aG93Il19" +
  ".ua_zddXxHUfKKptGmZMCsSSZvDtI07n3djDIx9HCMYKRWdGx0hOsOc_7jCUKXjVAFp8grmANJMUPTjF3sTEvDQ";

/** Structurally broken: not three dot-separated JWS-compact-serialization
 *  parts at all. A correct validator MUST reject this fixture (`ok:
 *  false`) without throwing, no matter how it parses tokens internally. */
export const MALFORMED_LICENSE_TOKEN = "not-a-real-license-token";

/** Same claims (and the same `kid`, `TEST_ONLY_LICENSE_SIGNING_KEY_ID) as
 *  VALID_LICENSE_TOKEN, but signed by a DIFFERENT, untrusted Ed25519
 *  private key (see keys.ts's `TEST_ONLY_WRONG_SIGNING_KEY_PUBLIC_PEM`) —
 *  not merely an unknown `kid`. A validator whose known-key set only
 *  contains `TEST_ONLY_LICENSE_SIGNING_KEY_PUBLIC_PEM` for this `kid` will
 *  find the `kid` recognized but the signature bytes invalid, proving it
 *  actually verifies the signature rather than trusting `kid` presence
 *  alone. A correct validator MUST reject this fixture (`ok: false`). */
export const WRONG_KEY_LICENSE_TOKEN =
  "eyJhbGciOiJFZERTQSIsImtpZCI6InRlc3Qtb25seS1saWNlbnNlLXNpZ25pbmcta2V5LXYxIiwidHlwIjoiSldUIn0" +
  ".eyJsaWNlbnNlSWQiOiJ0ZXN0LW9ubHktbGljZW5zZS12YWxpZCIsImxpY2Vuc2VlTmFtZSI6IlRlc3QgRml4dHVyZXMgQ28iLCJuYmYiOjE3NjcyMjU2MDAsImV4cCI6MTg5MzQ1NjAwMCwicHJvZHVjdHMiOlsia25vd2hvdyJdfQ" +
  ".7te19cN8rap2ct744hF6npbyK_4QpHb-LRtfBAnNQM-2ZpQTtKAn6IY3QRwk2cyGNNuM2QvyWb0j9egy8KU_CQ";
