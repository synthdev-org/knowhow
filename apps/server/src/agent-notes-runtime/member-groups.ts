import type { GroupDirectory, GroupMembership } from "@knowhow/agent-notes";
import type { MemberGroupLookup } from "@knowhow/identity";

/** The accounts reads the bridge may call; each is optional so a caller wires only what it needs. */
export interface MemberGroupReads {
  /** accounts' `ListMemberGroups`: the member's own groups with names (share target resolution, naming a group to a reader inside it). */
  memberGroups?: { execute(input: { tenantId: string; userId: string }): Promise<readonly { id: string; name: string }[]> };
  /** accounts' `ExistingGroupIds`: which of these ids are live groups (the hygiene and belief jobs). */
  existingGroupIds?: { execute(input: { tenantId: string; groupIds: readonly string[] }): Promise<readonly string[]> };
}

export interface MemberGroups extends MemberGroupLookup, GroupMembership, GroupDirectory {}

/**
 * The composition-root bridge between accounts/'s live membership read and the consumers of a viewer's group set
 * (identity/'s AgentKeyResolver, agent-notes/'s catalog, push validator, share/remember and the group jobs). Groups are always on (owner decision
 * 2026-12-29). Never memoised: a cache is a revocation delay. Failure handling (fail closed to []) belongs to each caller; an optional read left
 * unwired answers "no groups"/"no live group", never an error.
 */
export function createMemberGroups(
  read: { execute(input: { tenantId: string; userId: string }): Promise<readonly string[]> },
  more: MemberGroupReads = {},
): MemberGroups {
  return {
    groupIdsFor: async (tenantId, userId) => read.execute({ tenantId, userId }),
    isMember: async (tenantId, userId, groupId) => (await read.execute({ tenantId, userId })).includes(groupId),
    groupsOf: async (tenantId, userId) => (more.memberGroups ? await more.memberGroups.execute({ tenantId, userId }) : []),
    existing: async (tenantId, groupIds) => new Set(more.existingGroupIds && groupIds.length > 0 ? await more.existingGroupIds.execute({ tenantId, groupIds }) : []),
  };
}
