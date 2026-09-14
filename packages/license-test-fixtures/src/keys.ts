// TEST-ONLY Ed25519 key material for the shared license-validator contract
// tests (plan-knowhow-phase-3.md, "Own internal license check (PL6,
// defense-in-depth)"). This key pair signs the fixture tokens in tokens.ts
// and NOTHING else — it is never used to sign a real, honored license, and
// it is committed to the public npm registry deliberately, the same way
// `oidc-test-fixtures` commits mock OIDC provider material. If you are
// looking for the real license-signing key, it is not here and never will
// be — this package must stay safe to publish forever.
//
// The public key below was generated once, offline, via
// `generateKeyPairSync("ed25519")` (real randomness, used exactly once,
// never at module load — see tokens.ts's header comment for why that
// matters). The matching private key was used only to produce the
// pre-signed fixture tokens in tokens.ts and is deliberately NOT committed
// here: nothing in this package or its consumers ever needs to sign a new
// token with this exact key at runtime, and not shipping the private key
// removes any temptation to do so.

/** kid (JWT header `kid` / License's `keyVersion`) shared by every fixture
 *  token in tokens.ts that is meant to be found in a validator's known-key
 *  set. */
export const TEST_ONLY_LICENSE_SIGNING_KEY_ID = "test-only-license-signing-key-v1";

/** SPKI/PEM public key a `LicenseValidator` implementation's known-key set
 *  should be constructed with (alongside `TEST_ONLY_LICENSE_SIGNING_KEY_ID`
 *  as its `kid`) to exercise `VALID_LICENSE_TOKEN`/`EXPIRED_LICENSE_TOKEN`/
 *  `WRONG_KEY_LICENSE_TOKEN` correctly — e.g. for
 *  `packages/licensing`'s `JwtLicenseValidator`:
 *
 *  ```ts
 *  new JwtLicenseValidator({
 *    [TEST_ONLY_LICENSE_SIGNING_KEY_ID]: { publicKeyPem: TEST_ONLY_LICENSE_SIGNING_KEY_PUBLIC_PEM, revoked: false },
 *  });
 *  ```
 */
export const TEST_ONLY_LICENSE_SIGNING_KEY_PUBLIC_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAD5itxndlHL5zWF9TGX3R4VILP4uvdeYz4c7sqmIMkpk=
-----END PUBLIC KEY-----
`;

/** A second, DIFFERENT Ed25519 key pair's public key — deliberately never
 *  present in any validator's known-key set in these fixtures. It exists
 *  only so `WRONG_KEY_LICENSE_TOKEN`'s provenance is documented: that token
 *  is signed by this key's (uncommitted) private half while *claiming*
 *  `TEST_ONLY_LICENSE_SIGNING_KEY_ID` as its `kid`, proving a validator
 *  actually checks the signature bytes rather than trusting `kid` alone. */
export const TEST_ONLY_WRONG_SIGNING_KEY_PUBLIC_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA+Sl9U89f3Q7Xagvnzgl8bj1+lAMpz7jE72JjxKH4NO8=
-----END PUBLIC KEY-----
`;
