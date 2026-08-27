// accounts/app's revoke-invitation use case. Reuses the `invite` CASL
// capability — spec-accounts.md defines no separate ability rule for
// revocation. Revoking an unknown/already-resolved invitation is a silent
// no-op, matching this repo's idempotent-management-action convention
// (e.g. identity/'s ApiKeyRevoker).

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { InvitationRepository } from "../domain/invitation-repository.js";
import type { Role } from "../domain/role.js";

export interface RevokeInvitationDeps {
  invitationRepository: InvitationRepository;
}

export interface RevokeInvitationInput {
  actingRole: Role;
  tenantId: string;
  invitationId: string;
}

export class RevokeInvitation {
  constructor(private readonly deps: RevokeInvitationDeps) {}

  async execute(input: RevokeInvitationInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "invite", "Member");

    const invitation = await this.deps.invitationRepository.findById(input.tenantId, input.invitationId);
    if (invitation && invitation.status === "pending") {
      await this.deps.invitationRepository.updateStatus(input.tenantId, input.invitationId, "revoked");
    }
  }
}
