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

import type { MetricCounter } from "../domain/authentication-method.js";
import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { AgentKeyRevokeAllFailedError } from "../domain/errors.js";
import type { Role } from "../domain/role.js";
import type { SessionStore } from "../domain/session-store.js";
import type { UserRepository } from "../domain/user-repository.js";
import type { RevokeAllAgentKeysForUser } from "./revoke-all-agent-keys-for-user.js";

export interface RemoveMemberDeps {
  userRepository: UserRepository;
  sessionStore: SessionStore;
  /** spec-agent-notes.md R9a. Optional so tenants/tests without agent keys stay valid. */
  revokeAgentKeys?: Pick<RevokeAllAgentKeysForUser, "execute">;
  /** `agent_key_revoke_all_failed_total` */
  agentKeyRevokeAllFailures?: MetricCounter;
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
   *  admin; when it throws, no session or key is revoked either), {@link
   *  AgentKeyRevokeAllFailedError} (suspended and sessions revoked, keys not:
   *  repeat the removal). */
  async execute(input: RemoveMemberInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "remove", "Member");

    await this.deps.userRepository.updateStatus(input.tenantId, input.targetUserId, "suspended");

    // R9a: the key revoke-all and the session revoke are independent. Settle both,
    // so a failing key revoke can never leave a removed member's session alive (and
    // vice versa), then rethrow. Both are idempotent, so repeating the removal retries.
    const [keys, sessions] = await Promise.allSettled([
      this.deps.revokeAgentKeys?.execute({ actingRole: input.actingRole, tenantId: input.tenantId, targetUserId: input.targetUserId }),
      this.deps.sessionStore.revokeAllForUser(input.tenantId, input.targetUserId),
    ]);
    if (keys.status === "rejected") {
      this.deps.agentKeyRevokeAllFailures?.add(1);
      console.error("accounts: agent key revoke-all failed after suspension", {
        tenantId: input.tenantId,
        userId: input.targetUserId,
        err: String(keys.reason),
      });
      throw new AgentKeyRevokeAllFailedError(input.targetUserId);
    }
    if (sessions.status === "rejected") {
      throw sessions.reason;
    }
  }
}
