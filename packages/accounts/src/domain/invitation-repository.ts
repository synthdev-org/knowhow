// Driven port (architecture rule 3). Sole owner of `accounts.invitation`
// reads/writes (architecture rule 11).

import type { Invitation, NewInvitation } from "./invitation.js";
import type { User } from "./user.js";

export interface InvitationRepository {
  /** Atomically revokes every pending invitation for the same email
   *  (case-insensitive) in the tenant, including under concurrent inserts.
   *  Throws `ForbiddenError`, writing nothing, unless the inviter is still an
   *  active admin of the tenant. */
  insert(input: NewInvitation): Promise<Invitation>;

  /**
   * Bootstrapping resolution path (no tenant context yet — same reasoning as
   * `UserRepository.findByEmail`). Deliberately no `tenantID` param.
   */
  findByTokenHash(tokenHash: Buffer): Promise<Invitation | null>;

  findById(tenantID: string, id: string): Promise<Invitation | null>;

  /**
   * Claims the invitation and creates its user in one transaction. `null`
   * (nothing written) unless it is still pending, unexpired, the newest
   * invitation for the email and sent by a user who is still an active admin. Throws `EmailAlreadyInUseError`, leaving it pending.
   */
  accept(
    invitation: Pick<Invitation, "tenantId" | "id" | "email">,
    passwordHash: string,
  ): Promise<User | null>;

  /**
   * Creates the passwordless active user of an SSO first sign-in in one transaction, with the role of the newest
   * invitation for `email` (same guards as `accept`: pending, unexpired, newest, sender still an active admin) and
   * marks that invitation accepted; `member` when there is none. Throws `EmailAlreadyInUseError` with nothing
   * written, so a lost race or a failed insert leaves the invitation pending.
   */
  // eslint-disable-next-line no-unused-vars -- parameter names in a type signature
  provisionSsoUser(tenantID: string, email: string): Promise<User>;

  /** Changes only a `pending` invitation, so a late revoke or accept cannot
   *  overwrite one that was already resolved. Any other pending invitation for
   *  the same email in the tenant is revoked with it. */
  updateStatus(tenantID: string, id: string, status: Invitation["status"]): Promise<void>;
}
