// The offline-verifiable signed license artifact (spec-licensing.md Decision
// 1). Plain data only (architecture rule 4) — `adapters/jwt/`'s
// `JwtLicenseValidator` is the only place a `jose`/JWT type ever exists;
// everything else in this module sees only this shape.

export interface License {
  licenseId: string;
  licenseeName: string;
  notBefore: Date;
  notAfter: Date;
  /** Which embedded public key (Decision 1's build-time key set) verified this token's signature. */
  keyVersion: string;
}
