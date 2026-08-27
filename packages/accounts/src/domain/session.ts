// spec-accounts.md "Domain model" — plain data only (architecture rule 4).

import type { Role } from "./role.js";

/**
 * An opaque, revocable, server-side session (spec-accounts.md Decision log
 * #4 — opaque + hashed, not a JWT; revocability outweighs statelessness).
 * Mirrors `accounts.session` 1:1.
 */
export interface Session {
  id: string;
  userId: string;
  tenantId: string;
  /** Hashed at rest via `hashOpaqueToken` — never the plaintext bearer token. */
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  /**
   * Set on logout, on `RemoveMember`, or on a role/status change an operator
   * wants to force-reauthenticate (design principle 4). `null` while active.
   */
  revokedAt: string | null;
}

/** Plain DTO in for `SessionStore.insert` (architecture rule 10). */
export interface NewSession {
  userId: string;
  tenantId: string;
  tokenHash: Buffer;
  expiresAt: string;
}

/**
 * The slice of the session's owning `User` that session resolution needs —
 * role/status/email, never `passwordHash` (spec-accounts.md guarantee 4).
 * Returned by `SessionStore.findByTokenHashWithUser` so `ResolveSession` can
 * authorize in a single round trip instead of a session lookup followed by a
 * separate tenant-scoped user fetch.
 */
export interface SessionUserSnapshot {
  id: string;
  tenantId: string;
  email: string;
  role: Role;
  status: "active" | "suspended";
}

/**
 * A resolved session joined with its owning user's snapshot — plain DTO out
 * of `SessionStore.findByTokenHashWithUser` (architecture rule 10).
 */
export interface SessionWithUser {
  session: Session;
  user: SessionUserSnapshot;
}
