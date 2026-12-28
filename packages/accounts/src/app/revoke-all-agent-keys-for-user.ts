// accounts/app wrapper over identity/'s AgentKeyUserRevoker (spec-agent-notes.md
// R9a). Admin-only; RemoveMember calls it after suspending the member.

import type { AgentKeyUserRevoker } from "@knowhow/identity";

import type { MetricCounter } from "../domain/authentication-method.js";
import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface RevokeAllAgentKeysForUserDeps {
  agentKeyUserRevoker: AgentKeyUserRevoker;
  /** `agent_key_revoked_total{actor=member_removal}`, added by the number of keys revoked. */
  revoked?: MetricCounter;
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
    const count = await this.deps.agentKeyUserRevoker.revokeAllForUser({ tenantId: input.tenantId, userId: input.targetUserId });
    if (count > 0) this.deps.revoked?.add(count, { actor: "member_removal" });
    console.info("accounts: agent keys revoked for user", { tenantId: input.tenantId, userId: input.targetUserId });
  }
}
