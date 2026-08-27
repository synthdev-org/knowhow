// Driven port (architecture rule 3). Sole owner of `accounts.session`
// reads/writes (architecture rule 11).

import type { NewSession, Session, SessionWithUser } from "./session.js";

export interface SessionStore {
  insert(input: NewSession): Promise<Session>;

  /**
   * Bootstrapping resolution path (no tenant context yet — same reasoning as
   * `UserRepository.findByEmail`). Deliberately no `tenantID` param.
   */
  findByTokenHash(tokenHash: Buffer): Promise<Session | null>;

  /**
   * Bootstrapping resolution path like `findByTokenHash`, but joined with
   * the owning user's role/status/email snapshot so `ResolveSession` costs a
   * single round trip (one SECURITY DEFINER call) instead of a session
   * lookup plus a separate SET-LOCAL-scoped user fetch. Returns `null` when
   * no session matches. Plain DTO out (architecture rule 10) — never the
   * user's `passwordHash`.
   */
  findByTokenHashWithUser(tokenHash: Buffer): Promise<SessionWithUser | null>;

  /** Idempotent — revoking an already-revoked session succeeds (architecture rule 12). */
  revoke(tenantID: string, id: string): Promise<void>;

  /** Used by `ResetPassword` and `RemoveMember` (design principle 4). */
  revokeAllForUser(tenantID: string, userId: string): Promise<void>;
}
