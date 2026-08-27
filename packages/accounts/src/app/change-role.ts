// accounts/app's change-role use case (spec-accounts.md "The 'last admin'
// invariant" — CASL answers "can an admin change roles in general," not
// "would this specific action leave the tenant with zero admins"; that
// domain invariant is enforced through the UserRepository port, not in
// authorization.ts). The invariant check is ATOMIC with the write —
// `updateRole`'s contract (domain/user-repository.ts) folds the
// other-active-admins check into the same repository transaction as the
// UPDATE, because a separate count-then-update here (two port calls, each
// its own committed transaction) let two concurrent mutual demotions both
// pass the count and zero out a tenant's admins.

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";
import type { UserRepository } from "../domain/user-repository.js";

export interface ChangeRoleDeps {
  userRepository: UserRepository;
}

export interface ChangeRoleInput {
  actingRole: Role;
  tenantId: string;
  targetUserId: string;
  newRole: Role;
}

export class ChangeRole {
  constructor(private readonly deps: ChangeRoleDeps) {}

  /** May throw {@link ForbiddenError}, {@link LastAdminError} (the latter
   *  propagated from `updateRole` — demoting the tenant's only active admin
   *  to member, spec-accounts.md Decision log #7: a hard error, never
   *  silent auto-promotion). */
  async execute(input: ChangeRoleInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "changeRole", "Member");

    await this.deps.userRepository.updateRole(input.tenantId, input.targetUserId, input.newRole);
  }
}
