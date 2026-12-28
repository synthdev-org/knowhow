// accounts/app wrapper over identity/'s AgentKeyRevoker (spec-agent-notes.md D13).
// A member may revoke only their own keys: ownership is checked here against
// the lister, and a key that is not theirs (or does not exist) is Forbidden,
// so neither case reveals anything. Admins revoke any key (idempotent).

import type { AgentKeyLister, AgentKeyRevoker } from "@knowhow/identity";

import type { MetricCounter } from "../domain/authentication-method.js";
import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { ForbiddenError } from "../domain/errors.js";
import type { Role } from "../domain/role.js";

export interface RevokeAgentKeyDeps {
  agentKeyRevoker: AgentKeyRevoker;
  agentKeyLister: AgentKeyLister;
  /** `agent_key_revoked_total{actor=self|admin}`: one per successful revoke call. */
  revoked?: MetricCounter;
}

export interface RevokeAgentKeyInput {
  actingRole: Role;
  actingUserId: string;
  tenantId: string;
  keyId: string;
}

export class RevokeAgentKey {
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  constructor(private readonly deps: RevokeAgentKeyDeps) {}

  async execute(input: RevokeAgentKeyInput): Promise<void> {
    const ability = defineAbilityFor(input.actingRole);
    assertCan(ability, "revoke", "AgentKey");

    const isAdmin = ability.can("manage", "AgentKey");
    if (!isAdmin) {
      const own = await this.deps.agentKeyLister.list({ tenantId: input.tenantId, userId: input.actingUserId });
      if (!own.some((key) => key.id === input.keyId)) {
        throw new ForbiddenError("revoke", "AgentKey");
      }
    }
    await this.deps.agentKeyRevoker.revoke({ tenantId: input.tenantId, keyId: input.keyId });
    this.deps.revoked?.add(1, { actor: isAdmin ? "admin" : "self" });
    console.info("accounts.agent_key_revoked", { tenantId: input.tenantId, keyId: input.keyId, actorUserId: input.actingUserId });
  }
}
