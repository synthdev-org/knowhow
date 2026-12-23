/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// accounts/app wrapper over identity/'s AgentKeyLister (spec-agent-notes.md D13):
// admins see every key of the tenant, members only their own.

import type { AgentKeyLister, AgentKeySummary } from "@knowhow/identity";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface ListAgentKeysDeps {
  agentKeyLister: AgentKeyLister;
}

export interface ListAgentKeysInput {
  actingRole: Role;
  actingUserId: string;
  tenantId: string;
}

export class ListAgentKeys {
  constructor(private readonly deps: ListAgentKeysDeps) {}

  // eslint-disable-next-line @typescript-eslint/require-await -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  async execute(input: ListAgentKeysInput): Promise<AgentKeySummary[]> {
    const ability = defineAbilityFor(input.actingRole);
    assertCan(ability, "read", "AgentKey");
    return this.deps.agentKeyLister.list({
      tenantId: input.tenantId,
      ...(ability.can("manage", "AgentKey") ? {} : { userId: input.actingUserId }),
    });
  }
}
