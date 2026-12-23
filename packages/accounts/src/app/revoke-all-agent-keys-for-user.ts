// accounts/app wrapper over identity/'s AgentKeyUserRevoker (spec-agent-notes.md
// R9a). Admin-only; RemoveMember calls it after suspending the member.

import type { AgentKeyUserRevoker } from "@knowhow/identity";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface RevokeAllAgentKeysForUserDeps {
  agentKeyUserRevoker: AgentKeyUserRevoker;
}

export interface RevokeAllAgentKeysForUserInput {
  actingRole: Role;
  tenantId: string;
  targetUserId: string;
}

export class RevokeAllAgentKeysForUser {
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  constructor(private readonly deps: RevokeAllAgentKeysForUserDeps) {}

  async execute(input: RevokeAllAgentKeysForUserInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "AgentKey");
    await this.deps.agentKeyUserRevoker.revokeAllForUser({ tenantId: input.tenantId, userId: input.targetUserId });
    console.info("accounts: agent keys revoked for user", { tenantId: input.tenantId, userId: input.targetUserId });
  }
}
