// Driven port (architecture rule 3). Sole owner of `accounts.invite_link`
// reads/writes (architecture rule 11).

import type { InviteLink, InviteLinkJoin, NewInviteLink, ResolvedInviteLink } from "./invite-link.js";
import type { User } from "./user.js";

export interface InviteLinkRepository {
  /**
   * Creates the tenant's link or replaces it (the old token stops working at
   * once). Throws `ForbiddenError`, writing nothing, unless the creator is
   * still an active admin of the tenant.
   */
  upsert(input: NewInviteLink): Promise<InviteLink>;

  findByTenantId(tenantId: string): Promise<InviteLink | null>;

  /** Idempotent: no link is a no-op. */
  delete(tenantId: string): Promise<void>;

  /** Bootstrapping resolution path (no tenant context yet). */
  findByTokenHash(tokenHash: Buffer): Promise<ResolvedInviteLink | null>;

  /**
   * Creates a `member` user (flagged `joined_by_link`) in one transaction with
   * a locking re-read of the link. `null`, nothing written, unless the link
   * still holds `tokenHash`, is unexpired and its creator is still an active
   * admin: a revoke or replace that has committed always wins. Throws
   * `EmailAlreadyInUseError`.
   */
  join(input: InviteLinkJoin): Promise<User | null>;
}
