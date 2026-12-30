// Group management use cases (docs/plans/plan-memory-groups.md G1, D4/D8). Authorize-then-delegate, like projects.ts:
// the tenant, the acting role and the acting user come from the session only. Reads: both roles (a member sees only the
// groups they belong to); every write is `manage Group` (admin). Group names appear in no metric label; logs carry ids only.
import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { GroupNotFoundError } from "../domain/errors.js";
import { normalizeGroupName, resolveMaxGroupsPerMember, type Group, type GroupMemberEntry, type GroupSource, type GroupSummary } from "../domain/group.js";
import type { GroupRepository } from "../domain/group-repository.js";
import type { Role } from "../domain/role.js";

export type GroupOp = "create" | "rename" | "delete" | "member_add" | "member_remove";

export interface GroupDeps {
  groups: GroupRepository;
  /** `accounts_group_changes_total{op,source}`; closed enums only. */
  changed?: (op: GroupOp, source: GroupSource) => void;
  /** Structured audit line (`accounts.group_created|renamed|deleted|member_added|member_removed`); ids only, never a name. */
  auditLog?: (event: string, fields: Record<string, unknown>) => void;
  /** MEMORY_MAX_GROUPS_PER_MEMBER (default 50, hard max 200). */
  maxGroupsPerMember?: number;
}

interface Acting {
  actingRole: Role;
  actingUserId: string;
  tenantId: string;
}

const manage = (role: Role): void => {
  assertCan(defineAbilityFor(role), "manage", "Group");
};

export class CreateGroup {
  constructor(private readonly deps: GroupDeps) {}
  async execute(input: Acting & { name: string }): Promise<Group> {
    manage(input.actingRole);
    const group = await this.deps.groups.create({ tenantId: input.tenantId, name: normalizeGroupName(input.name), createdBy: input.actingUserId });
    this.deps.changed?.("create", group.source);
    this.deps.auditLog?.("accounts.group_created", { tenantId: input.tenantId, groupId: group.id, actingUserId: input.actingUserId });
    return group;
  }
}

export class RenameGroup {
  constructor(private readonly deps: GroupDeps) {}
  async execute(input: Acting & { groupId: string; name: string }): Promise<Group> {
    manage(input.actingRole);
    const group = await this.deps.groups.rename(input.tenantId, input.groupId, normalizeGroupName(input.name));
    if (group === null) throw new GroupNotFoundError();
    this.deps.changed?.("rename", group.source);
    this.deps.auditLog?.("accounts.group_renamed", { tenantId: input.tenantId, groupId: group.id, actingUserId: input.actingUserId });
    return group;
  }
}

export class DeleteGroup {
  constructor(private readonly deps: GroupDeps) {}
  /** Revocation is the membership delete (immediate); reverting the group's notes to private is a G3 hygiene job, not this path. */
  async execute(input: Acting & { groupId: string }): Promise<void> {
    manage(input.actingRole);
    const group = await this.deps.groups.findById(input.tenantId, input.groupId);
    if (group === null || !(await this.deps.groups.delete(input.tenantId, input.groupId))) throw new GroupNotFoundError();
    this.deps.changed?.("delete", group.source);
    this.deps.auditLog?.("accounts.group_deleted", { tenantId: input.tenantId, groupId: input.groupId, actingUserId: input.actingUserId });
  }
}

export class AddGroupMember {
  constructor(private readonly deps: GroupDeps) {}
  async execute(input: Acting & { groupId: string; userId: string }): Promise<"added" | "exists"> {
    manage(input.actingRole);
    const outcome = await this.deps.groups.addMember({ tenantId: input.tenantId, groupId: input.groupId, userId: input.userId, addedBy: input.actingUserId, maxGroupsPerMember: resolveMaxGroupsPerMember(this.deps.maxGroupsPerMember) });
    if (outcome === "added") {
      this.deps.changed?.("member_add", "local");
      this.deps.auditLog?.("accounts.group_member_added", { tenantId: input.tenantId, groupId: input.groupId, userId: input.userId, actingUserId: input.actingUserId });
    }
    return outcome;
  }
}

export class RemoveGroupMember {
  constructor(private readonly deps: GroupDeps) {}
  /** Idempotent: removing a non-member answers false, not an error. Their next request already lacks the group (no cache, no job). */
  async execute(input: Acting & { groupId: string; userId: string }): Promise<boolean> {
    manage(input.actingRole);
    const removed = await this.deps.groups.removeMember(input.tenantId, input.groupId, input.userId);
    if (removed) {
      this.deps.changed?.("member_remove", "local");
      this.deps.auditLog?.("accounts.group_member_removed", { tenantId: input.tenantId, groupId: input.groupId, userId: input.userId, actingUserId: input.actingUserId });
    }
    return removed;
  }
}

export class ListGroups {
  constructor(private readonly deps: Pick<GroupDeps, "groups">) {}
  /** Admin: every group in the tenant. Member: only the groups they belong to (no group-name enumeration, plan risk 7). */
  async execute(input: { actingRole: Role; actingUserId: string; tenantId: string; mineOnly?: boolean }): Promise<GroupSummary[]> {
    assertCan(defineAbilityFor(input.actingRole), "read", "Group");
    return input.actingRole === "admin" && input.mineOnly !== true ? await this.deps.groups.listAll(input.tenantId) : await this.deps.groups.listForUser(input.tenantId, input.actingUserId);
  }
}

export class ListGroupMembers {
  constructor(private readonly deps: Pick<GroupDeps, "groups">) {}
  async execute(input: { actingRole: Role; tenantId: string; groupId: string }): Promise<GroupMemberEntry[]> {
    manage(input.actingRole);
    if ((await this.deps.groups.findById(input.tenantId, input.groupId)) === null) throw new GroupNotFoundError();
    return await this.deps.groups.listMembers(input.tenantId, input.groupId);
  }
}

/**
 * The read the identity bridge calls once per authenticated request (plan D2.2). No role check: it is an internal port, the
 * caller is the credential resolver, never an HTTP route. Fails by throwing; the bridge turns any throw into an empty set.
 */
export class ListMemberGroupIds {
  constructor(private readonly deps: { groups: Pick<GroupRepository, "listGroupIdsForUser">; directoryMaxStalenessMs?: number }) {}
  async execute(input: { tenantId: string; userId: string }): Promise<string[]> {
    return await this.deps.groups.listGroupIdsForUser(input.tenantId, input.userId, { directoryMaxStalenessMs: this.deps.directoryMaxStalenessMs });
  }
}

/**
 * The member's own groups (id and name), for resolving a share target and naming a note's group to a reader who is in it (plan-memory-groups.md G3).
 * Internal port for the agent-notes bridge, no role check. Live memberships of existing groups only, the same set the viewer predicate uses.
 */
export class ListMemberGroups {
  constructor(private readonly deps: { groups: Pick<GroupRepository, "listForUser" | "listGroupIdsForUser">; directoryMaxStalenessMs?: number }) {}
  async execute(input: { tenantId: string; userId: string }): Promise<{ id: string; name: string }[]> {
    // The id set is the one the viewer predicate gets (stale directory rows excluded); the name list only labels it.
    const live = new Set(await this.deps.groups.listGroupIdsForUser(input.tenantId, input.userId, { directoryMaxStalenessMs: this.deps.directoryMaxStalenessMs }));
    return (await this.deps.groups.listForUser(input.tenantId, input.userId)).filter((g) => live.has(g.id)).map((g) => ({ id: g.id, name: g.name }));
  }
}

/** Which of these group ids still exist in the tenant (the hygiene job and the belief job; never a membership read). Internal port, no role check. */
export class ExistingGroupIds {
  constructor(private readonly deps: { groups: Pick<GroupRepository, "listAll"> }) {}
  async execute(input: { tenantId: string; groupIds: readonly string[] }): Promise<string[]> {
    const wanted = new Set(input.groupIds);
    return (await this.deps.groups.listAll(input.tenantId)).map((g) => g.id).filter((id) => wanted.has(id));
  }
}
