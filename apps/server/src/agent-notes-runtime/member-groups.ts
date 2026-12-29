import type { GroupDirectory, GroupMembership } from "@knowhow/agent-notes";
import type { MemberGroupLookup } from "@knowhow/identity";

/** The accounts reads the bridge may call; each is optional so a caller wires only what it needs. */
export interface MemberGroupReads {
  /** accounts' `ListMemberGroups`: the member's own groups with names (share target resolution, naming a group to a reader inside it). */
  memberGroups?: { execute(input: { tenantId: string; userId: string }): Promise<readonly { id: string; name: string }[]> };
  /** accounts' `ExistingGroupIds`: which of these ids are live groups (the hygiene and belief jobs). */
  existingGroupIds?: { execute(input: { tenantId: string; groupIds: readonly string[] }): Promise<readonly string[]> };
}

/**
 * The composition-root bridge between accounts/'s live membership read and the consumers of a viewer's group set
 * (identity/'s AgentKeyResolver, agent-notes/'s catalog, push validator, share/remember and the group jobs). With groups off it answers "no groups"
 * WITHOUT touching the group tables (a groupless deployment never reads them; plan-memory-groups.md G2), and "no group exists" to the jobs, so group
 * notes are inert. Never memoised: a cache is a revocation delay. Failure handling (fail closed to []) belongs to each caller.
 */
export function createMemberGroups(
  read: { execute(input: { tenantId: string; userId: string }): Promise<readonly string[]> },
  enabled: boolean,
  more: MemberGroupReads = {},
): MemberGroupLookup & GroupMembership & GroupDirectory {
  return {
    groupIdsFor: async (tenantId, userId) => (enabled ? await read.execute({ tenantId, userId }) : []),
    isMember: async (tenantId, userId, groupId) => enabled && (await read.execute({ tenantId, userId })).includes(groupId),
    groupsOf: async (tenantId, userId) => (enabled && more.memberGroups ? await more.memberGroups.execute({ tenantId, userId }) : []),
    existing: async (tenantId, groupIds) => new Set(enabled && more.existingGroupIds && groupIds.length > 0 ? await more.existingGroupIds.execute({ tenantId, groupIds }) : []),
  };
}
