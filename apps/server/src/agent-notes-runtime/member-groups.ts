import type { GroupMembership } from "@knowhow/agent-notes";
import type { MemberGroupLookup } from "@knowhow/identity";

/**
 * The composition-root bridge between accounts/'s live membership read and the two consumers of a viewer's group set
 * (identity/'s AgentKeyResolver, agent-notes/'s catalog and push validator). With groups off it answers "no groups" WITHOUT
 * touching the group tables (a groupless deployment never reads them; plan-memory-groups.md G2). Never memoised: a cache is a
 * revocation delay. Failure handling (fail closed to []) belongs to each caller.
 */
export function createMemberGroups(read: { execute(input: { tenantId: string; userId: string }): Promise<readonly string[]> }, enabled: boolean): MemberGroupLookup & GroupMembership {
  return {
    groupIdsFor: async (tenantId, userId) => (enabled ? await read.execute({ tenantId, userId }) : []),
    isMember: async (tenantId, userId, groupId) => enabled && (await read.execute({ tenantId, userId })).includes(groupId),
  };
}
