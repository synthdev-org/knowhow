// accounts/app's list-teammates use case. Any active member can read the
// roster (spec-accounts.md "Authorization model (CASL)" — `can('read',
// 'Member')` is unconditional).

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";
import { toMemberSummary, type MemberSummary } from "../domain/user.js";
import type { UserRepository } from "../domain/user-repository.js";

export interface ListMembersDeps {
  userRepository: UserRepository;
}

export interface ListMembersInput {
  actingRole: Role;
  tenantId: string;
}

export class ListMembers {
  constructor(private readonly deps: ListMembersDeps) {}

  async execute(input: ListMembersInput): Promise<MemberSummary[]> {
    assertCan(defineAbilityFor(input.actingRole), "read", "Member");
    const members = await this.deps.userRepository.findActiveByTenantId(input.tenantId);
    // Never return passwordHash across the barrel (spec-accounts.md
    // guarantee 4) — strip it here, the one call site every ListMembers
    // caller goes through.
    return members.map(toMemberSummary);
  }
}
