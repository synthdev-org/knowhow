// Driven port (architecture rule 3). Sole owner of `accounts.invitation`
// reads/writes (architecture rule 11).

import type { Invitation, NewInvitation } from "./invitation.js";

export interface InvitationRepository {
  /** Atomically revokes every pending invitation for the same email
   *  (case-insensitive) in the tenant, including under concurrent inserts. */
  insert(input: NewInvitation): Promise<Invitation>;

  /**
   * Bootstrapping resolution path (no tenant context yet — same reasoning as
   * `UserRepository.findByEmail`). Deliberately no `tenantID` param.
   */
  findByTokenHash(tokenHash: Buffer): Promise<Invitation | null>;

  findById(tenantID: string, id: string): Promise<Invitation | null>;

  /** Changes only a `pending` invitation, so a late revoke or accept cannot
   *  overwrite one that was already resolved. Any other pending invitation for
   *  the same email in the tenant is revoked with it. */
  updateStatus(tenantID: string, id: string, status: Invitation["status"]): Promise<void>;
}
