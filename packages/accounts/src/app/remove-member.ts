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
import { AgentKeyRevokeAllFailedError, MemberNotePurgeFailedError, MemberNotePurgeIncompleteError } from "../domain/errors.js";
import type { GroupRepository } from "../domain/group-repository.js";
import type { MemberNotePurger } from "../domain/agent-note-ports.js";
import type { Role } from "../domain/role.js";
import type { SessionStore } from "../domain/session-store.js";
import type { UserRepository } from "../domain/user-repository.js";
import type { RevokeAllAgentKeysForUser } from "./revoke-all-agent-keys-for-user.js";

export interface RemoveMemberDeps {
  userRepository: UserRepository;
  sessionStore: SessionStore;
  /** spec-agent-notes.md R9a. Optional so tenants/tests without agent keys stay valid. */
  revokeAgentKeys?: Pick<RevokeAllAgentKeysForUser, "execute">;
  /** `agent_key_revoke_all_failures_total` */
  agentKeyRevokeAllFailures?: MetricCounter;
  /** spec-shared-memory.md R15: purges the member's private notes. Absent when agent notes are off. */
  purgeMemberNotes?: MemberNotePurger;
  /** `member_note_purge_failures_total` */
  memberNotePurgeFailures?: MetricCounter;
  /** plan-memory-groups.md D4: drops the member's group memberships in the same use case (absent when groups are off). Idempotent. */
  groupMemberships?: Pick<GroupRepository, "deleteMembershipsForUser">;
  /** `accounts_member_removed_total{notes_cleanup=ok|partial|error|skipped_flag_off}`: one per removal that suspended the member. */
  memberRemoved?: MetricCounter;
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
   *  repeat the removal), {@link MemberNotePurgeFailedError} (same, private notes not fully purged). */
  async execute(input: RemoveMemberInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "remove", "Member");

    await this.deps.userRepository.updateStatus(input.tenantId, input.targetUserId, "suspended");

    // R9a: the key revoke-all and the session revoke are independent. Settle both, so a failing key revoke can never leave a removed
    // member's session alive (and vice versa), then rethrow. Both are idempotent, so repeating the removal retries.
    // Group memberships go in the same settle: a failing step never blocks the others, and repeating the removal retries it.
    const [keys, sessions, groups] = await Promise.allSettled([
      this.deps.revokeAgentKeys?.execute({ actingRole: input.actingRole, tenantId: input.tenantId, targetUserId: input.targetUserId }),
      this.deps.sessionStore.revokeAllForUser(input.tenantId, input.targetUserId),
      this.deps.groupMemberships?.deleteMembershipsForUser(input.tenantId, input.targetUserId),
    ]);
    // R15 (review S2): purge only AFTER the keys settled, so a key-authorised write cannot land a private note behind the purge's scan.
    // If the key revoke failed the purge still runs (best effort) and the removal throws, so the operator repeats it.
    const notes = await Promise.allSettled([this.deps.purgeMemberNotes?.execute({ tenantId: input.tenantId, targetUserId: input.targetUserId })]).then((r) => r[0]);
    const cleanup = this.deps.purgeMemberNotes === undefined ? "skipped_flag_off" : notes.status === "fulfilled" ? "ok" : notes.reason instanceof MemberNotePurgeIncompleteError ? "partial" : "error";
    this.deps.memberRemoved?.add(1, { notes_cleanup: cleanup });
    if (notes.status === "rejected") {
      // Removal still completes (keys and sessions are revoked), so this log is the only trace of a left-over private note.
      // eslint-disable-next-line no-console
      console.warn("accounts.member_removed_cleanup_incomplete", { tenantId: input.tenantId, memberId: input.targetUserId, outcome: cleanup, ...(notes.reason instanceof MemberNotePurgeIncompleteError && { requested: notes.reason.requested, remaining: true }) });
      this.deps.memberNotePurgeFailures?.add(1);
      console.error("accounts: private note purge failed after suspension", { tenantId: input.tenantId, userId: input.targetUserId, err: String(notes.reason) });
    }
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
    if (groups.status === "rejected") {
      console.error("accounts: group membership delete failed after suspension", { tenantId: input.tenantId, userId: input.targetUserId, err: String(groups.reason) });
      throw groups.reason;
    }
    if (notes.status === "rejected") {
      throw new MemberNotePurgeFailedError(input.targetUserId);
    }
  }
}
