// spec-accounts.md "Domain model" — plain data only (architecture rule 4).

/**
 * A single-use, expiring, opaque password-reset token. Mirrors
 * `accounts.password_reset` 1:1. `ResetPassword` rejects `used`/`expired`
 * tokens and revokes the user's open sessions on success (design principle
 * 4 — revocability is the point of server-side sessions).
 */
export interface PasswordReset {
  id: string;
  tenantId: string;
  userId: string;
  /** Hashed at rest via `hashOpaqueToken` — same pattern as `Session.tokenHash`. */
  tokenHash: string;
  status: "pending" | "used" | "expired";
  expiresAt: string;
  createdAt: string;
}

/** Plain DTO in for `PasswordResetRepository.insert` (architecture rule 10). */
export interface NewPasswordReset {
  tenantId: string;
  userId: string;
  tokenHash: Buffer;
  expiresAt: string;
}
