/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// accounts/app wrapper over identity/'s AgentKeyIssuer (spec-agent-notes.md
// D13/D14/R9a; mirrors issue-webhook-token.ts). A member issues a key for
// THEMSELVES only. Order: commit the insert, THEN re-check the user is still
// active and revoke the key if not, closing the race where a late issue
// outlives RemoveMember's revoke-all (no cross-module transaction, rule 9).

import type { AgentKeyIssuer, AgentKeyRevoker, IssuedAgentKey } from "@knowhow/identity";

import { defaultAgentKeyDisplayName, validateAgentKeyDisplayName } from "../domain/agent-key-display-name.js";
import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { ForbiddenError } from "../domain/errors.js";
import type { Role } from "../domain/role.js";
import type { UserRepository } from "../domain/user-repository.js";

export interface IssueAgentKeyDeps {
  agentKeyIssuer: AgentKeyIssuer;
  agentKeyRevoker: AgentKeyRevoker;
  userRepository: UserRepository;
  /** `agent_key_issued_total{memory_write}`; a privilege grant when true. */
  issuedCounter?: { add(value: number, attributes?: Record<string, string>): void };
}

export interface IssueAgentKeyInput {
  actingRole: Role;
  actingUserId: string;
  tenantId: string;
  /** Optional; defaults to the member's name (their email's local part). */
  displayName?: string;
  /** Grants `memory_write` on the new key (D5/OQ2); default false (read-only). */
  memoryWrite?: boolean;
}

export class IssueAgentKey {
  constructor(private readonly deps: IssueAgentKeyDeps) {}

  /** May throw ForbiddenError, ValidationError, or identity's AgentKeyLimitReachedError. */
  async execute(input: IssueAgentKeyInput): Promise<IssuedAgentKey> {
    assertCan(defineAbilityFor(input.actingRole), "create", "AgentKey");

    const user = await this.deps.userRepository.findById(input.tenantId, input.actingUserId);
    if (user === null || user.status !== "active") {
      throw new ForbiddenError("create", "AgentKey");
    }
    const displayName = validateAgentKeyDisplayName(input.displayName ?? defaultAgentKeyDisplayName(user.email));

    const issued = await this.deps.agentKeyIssuer.issue({ tenantId: input.tenantId, userId: user.id, displayName, memoryWrite: input.memoryWrite === true });

    const after = await this.deps.userRepository.findById(input.tenantId, input.actingUserId);
    if (after === null || after.status !== "active") {
      await this.deps.agentKeyRevoker.revoke({ tenantId: input.tenantId, keyId: issued.id });
      throw new ForbiddenError("create", "AgentKey");
    }

    // Audit line: ids only, never the token.
    console.info("accounts.agent_key_issued", { tenantId: input.tenantId, actorUserId: input.actingUserId, userId: user.id, keyId: issued.id, memoryWrite: issued.memoryWrite, expiresAt: issued.expiresAt });
    this.deps.issuedCounter?.add(1, { memory_write: String(issued.memoryWrite) });
    return issued;
  }
}
