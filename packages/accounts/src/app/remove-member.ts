// accounts/app's remove-teammate use case (spec-accounts.md "The 'last
// admin' invariant" plus design principle 4 — revocability: removing a
// member also force-revokes their sessions). The invariant check is ATOMIC
// with the suspension — `updateStatus`'s contract
// (domain/user-repository.ts) folds the other-active-admins check into the
// same repository transaction as the UPDATE, because a separate
// count-then-update here (two port calls, each its own committed
// transaction) let two concurrent last-admin-removing operations both pass
// the count and zero out a tenant's admins. Suspending a target that is not
// an active admin is always allowed, even in a tenant with no other admins.

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";
import type { SessionStore } from "../domain/session-store.js";
import type { UserRepository } from "../domain/user-repository.js";

export interface RemoveMemberDeps {
  userRepository: UserRepository;
  sessionStore: SessionStore;
}

export interface RemoveMemberInput {
  actingRole: Role;
  tenantId: string;
  targetUserId: string;
}

export class RemoveMember {
  constructor(private readonly deps: RemoveMemberDeps) {}

  /** May throw {@link ForbiddenError}, {@link LastAdminError} (the latter
   *  propagated from `updateStatus` — suspending the tenant's only active
   *  admin; when it throws, no session is revoked either). */
  async execute(input: RemoveMemberInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "remove", "Member");

    await this.deps.userRepository.updateStatus(input.tenantId, input.targetUserId, "suspended");
    await this.deps.sessionStore.revokeAllForUser(input.tenantId, input.targetUserId);
  }
}
