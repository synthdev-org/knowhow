// Group use cases over an in-memory GroupRepository fake (rule-testing rule 4: fakes at the port only).
import { describe, expect, it, vi } from "vitest";

import { ForbiddenError, GroupConflictError, GroupNotFoundError, ValidationError } from "../domain/errors.js";
import type { Group, GroupMemberEntry, GroupSummary } from "../domain/group.js";
import type { GroupRepository } from "../domain/group-repository.js";
import { AddGroupMember, CreateGroup, DeleteGroup, ListGroupMembers, ListGroups, ListMemberGroupIds, ListMemberGroups, ExistingGroupIds, RemoveGroupMember, RenameGroup, type GroupDeps } from "./groups.js";

const T = "11111111-1111-1111-1111-111111111111";
const ADMIN = "aaaaaaaa-0000-0000-0000-000000000001";
const U1 = "bbbbbbbb-0000-0000-0000-000000000001";
const U2 = "bbbbbbbb-0000-0000-0000-000000000002";

function fakeRepo() {
  const groups = new Map<string, Group>();
  const members = new Set<string>(); // `${groupId}:${userId}`
  let seq = 0;
  const calls = { addMember: [] as Array<{ maxGroupsPerMember: number }>, staleness: [] as Array<number | undefined> };
  const repo: GroupRepository = {
    create: async ({ tenantId, name, createdBy }) => {
      if ([...groups.values()].some((g) => g.tenantId === tenantId && g.name.toLowerCase() === name.toLowerCase())) throw new GroupConflictError("name_taken");
      const g: Group = { id: `g${++seq}`, tenantId, name, source: "local", externalId: null, createdBy, createdAt: "t", updatedAt: "t" };
      groups.set(g.id, g);
      return g;
    },
    rename: async (tenantId, id, name) => {
      const g = groups.get(id);
      if (!g || g.tenantId !== tenantId) return null;
      g.name = name;
      return g;
    },
    findById: async (tenantId, id) => (groups.get(id)?.tenantId === tenantId ? (groups.get(id) ?? null) : null),
    delete: async (tenantId, id) => {
      if (groups.get(id)?.tenantId !== tenantId) return false;
      for (const m of [...members]) if (m.startsWith(`${id}:`)) members.delete(m);
      groups.delete(id);
      return true;
    },
    listAll: async (tenantId) => [...groups.values()].filter((g) => g.tenantId === tenantId).map((g): GroupSummary => ({ ...g, memberCount: [...members].filter((m) => m.startsWith(`${g.id}:`)).length })),
    listForUser: async (tenantId, userId) => (await repo.listAll(tenantId)).filter((g) => members.has(`${g.id}:${userId}`)),
    listMembers: async (_t, id): Promise<GroupMemberEntry[]> => [...members].filter((m) => m.startsWith(`${id}:`)).map((m) => ({ groupId: id, userId: m.split(":")[1]!, email: "e", source: "local", addedAt: "t" })),
    addMember: async (i) => {
      calls.addMember.push({ maxGroupsPerMember: i.maxGroupsPerMember });
      if (!groups.has(i.groupId)) throw new GroupNotFoundError();
      if (members.has(`${i.groupId}:${i.userId}`)) return "exists";
      members.add(`${i.groupId}:${i.userId}`);
      return "added";
    },
    removeMember: async (_t, g, u) => members.delete(`${g}:${u}`),
    deleteMembershipsForUser: async () => 0,
    applyDirectorySnapshot: async () => ({ added: 0, removed: 0, refreshed: 0, ignored: 0 }),
    listGroupIdsForUser: async (_t, userId, opts) => {
      calls.staleness.push(opts?.directoryMaxStalenessMs);
      return [...members].filter((m) => m.endsWith(`:${userId}`)).map((m) => m.split(":")[0]!).sort();
    },
  };
  return { repo, calls };
}

function setup(extra: Partial<GroupDeps> = {}) {
  const { repo, calls } = fakeRepo();
  const changed = vi.fn();
  const auditLog = vi.fn();
  const deps: GroupDeps = { groups: repo, changed, auditLog, ...extra };
  return { repo, calls, changed, auditLog, deps };
}

const acting = { actingRole: "admin" as const, actingUserId: ADMIN, tenantId: T };

describe("group use cases: authorization", () => {
  it.each([
    ["CreateGroup", (d: GroupDeps) => new CreateGroup(d).execute({ ...acting, actingRole: "member", name: "x" })],
    ["RenameGroup", (d: GroupDeps) => new RenameGroup(d).execute({ ...acting, actingRole: "member", groupId: "g1", name: "x" })],
    ["DeleteGroup", (d: GroupDeps) => new DeleteGroup(d).execute({ ...acting, actingRole: "member", groupId: "g1" })],
    ["AddGroupMember", (d: GroupDeps) => new AddGroupMember(d).execute({ ...acting, actingRole: "member", groupId: "g1", userId: U1 })],
    ["RemoveGroupMember", (d: GroupDeps) => new RemoveGroupMember(d).execute({ ...acting, actingRole: "member", groupId: "g1", userId: U1 })],
    ["ListGroupMembers", (d: GroupDeps) => new ListGroupMembers(d).execute({ actingRole: "member", tenantId: T, groupId: "g1" })],
  ])("%s is refused for a member before the repository is touched", async (_n, run) => {
    const { deps, changed, auditLog } = setup();
    const spy = vi.spyOn(deps.groups, "create");
    await expect(run(deps)).rejects.toBeInstanceOf(ForbiddenError);
    expect(spy).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalled();
  });
});

describe("CreateGroup / RenameGroup", () => {
  it("trims the name, counts one create and audits ids only", async () => {
    const { deps, changed, auditLog } = setup();
    const g = await new CreateGroup(deps).execute({ ...acting, name: "  Platform  " });
    expect(g.name).toBe("Platform");
    expect(changed).toHaveBeenCalledWith("create", "local");
    const [event, fields] = auditLog.mock.calls[0]!;
    expect(event).toBe("accounts.group_created");
    expect(JSON.stringify(fields)).not.toContain("Platform");
  });

  it("refuses a duplicate name regardless of case", async () => {
    const { deps, changed } = setup();
    await new CreateGroup(deps).execute({ ...acting, name: "Platform" });
    await expect(new CreateGroup(deps).execute({ ...acting, name: "PLATFORM" })).rejects.toMatchObject({ reason: "name_taken" });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("rejects an invalid name before the repository", async () => {
    const { deps } = setup();
    await expect(new CreateGroup(deps).execute({ ...acting, name: "   " })).rejects.toBeInstanceOf(ValidationError);
  });

  it("renames, and answers GroupNotFound for an unknown id", async () => {
    const { deps, changed } = setup();
    const g = await new CreateGroup(deps).execute({ ...acting, name: "A" });
    expect((await new RenameGroup(deps).execute({ ...acting, groupId: g.id, name: "B" })).name).toBe("B");
    expect(changed).toHaveBeenLastCalledWith("rename", "local");
    await expect(new RenameGroup(deps).execute({ ...acting, groupId: "nope", name: "C" })).rejects.toBeInstanceOf(GroupNotFoundError);
  });
});

describe("membership", () => {
  it("add is idempotent: the second add counts and audits nothing", async () => {
    const { deps, changed } = setup();
    const g = await new CreateGroup(deps).execute({ ...acting, name: "A" });
    changed.mockClear();
    expect(await new AddGroupMember(deps).execute({ ...acting, groupId: g.id, userId: U1 })).toBe("added");
    expect(await new AddGroupMember(deps).execute({ ...acting, groupId: g.id, userId: U1 })).toBe("exists");
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith("member_add", "local");
  });

  it("passes the configured per-member cap clamped to the hard maximum of 200", async () => {
    const { deps, calls } = setup({ maxGroupsPerMember: 9999 });
    const g = await new CreateGroup(deps).execute({ ...acting, name: "A" });
    await new AddGroupMember(deps).execute({ ...acting, groupId: g.id, userId: U1 });
    expect(calls.addMember[0]).toEqual({ maxGroupsPerMember: 200 });
  });

  it("uses 50 when no cap is configured", async () => {
    const { deps, calls } = setup();
    const g = await new CreateGroup(deps).execute({ ...acting, name: "A" });
    await new AddGroupMember(deps).execute({ ...acting, groupId: g.id, userId: U1 });
    expect(calls.addMember[0]).toEqual({ maxGroupsPerMember: 50 });
  });

  it("remove is idempotent: removing a non-member answers false and counts nothing", async () => {
    const { deps, changed } = setup();
    const g = await new CreateGroup(deps).execute({ ...acting, name: "A" });
    await new AddGroupMember(deps).execute({ ...acting, groupId: g.id, userId: U1 });
    changed.mockClear();
    expect(await new RemoveGroupMember(deps).execute({ ...acting, groupId: g.id, userId: U1 })).toBe(true);
    expect(await new RemoveGroupMember(deps).execute({ ...acting, groupId: g.id, userId: U1 })).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith("member_remove", "local");
  });

  it("a removed member's lookup no longer contains the group on the very next call", async () => {
    const { deps } = setup();
    const lookup = new ListMemberGroupIds({ groups: deps.groups });
    const g = await new CreateGroup(deps).execute({ ...acting, name: "A" });
    await new AddGroupMember(deps).execute({ ...acting, groupId: g.id, userId: U1 });
    expect(await lookup.execute({ tenantId: T, userId: U1 })).toEqual([g.id]);
    await new RemoveGroupMember(deps).execute({ ...acting, groupId: g.id, userId: U1 });
    expect(await lookup.execute({ tenantId: T, userId: U1 })).toEqual([]);
  });
});

describe("DeleteGroup", () => {
  it("deletes membership and group, so no member holds the id afterwards", async () => {
    const { deps, changed } = setup();
    const g = await new CreateGroup(deps).execute({ ...acting, name: "A" });
    await new AddGroupMember(deps).execute({ ...acting, groupId: g.id, userId: U1 });
    await new DeleteGroup(deps).execute({ ...acting, groupId: g.id });
    expect(await new ListMemberGroupIds({ groups: deps.groups }).execute({ tenantId: T, userId: U1 })).toEqual([]);
    expect(changed).toHaveBeenLastCalledWith("delete", "local");
  });

  it("answers GroupNotFound for an absent group and counts nothing", async () => {
    const { deps, changed } = setup();
    await expect(new DeleteGroup(deps).execute({ ...acting, groupId: "nope" })).rejects.toBeInstanceOf(GroupNotFoundError);
    expect(changed).not.toHaveBeenCalled();
  });

  it("cannot delete another tenant's group (same answer as absent)", async () => {
    const { deps } = setup();
    const g = await new CreateGroup(deps).execute({ ...acting, name: "A" });
    await expect(new DeleteGroup(deps).execute({ ...acting, tenantId: "22222222-2222-2222-2222-222222222222", groupId: g.id })).rejects.toBeInstanceOf(GroupNotFoundError);
  });
});

describe("ListGroups", () => {
  it("shows an admin every group and a member only their own", async () => {
    const { deps } = setup();
    const a = await new CreateGroup(deps).execute({ ...acting, name: "A" });
    await new CreateGroup(deps).execute({ ...acting, name: "B" });
    await new AddGroupMember(deps).execute({ ...acting, groupId: a.id, userId: U1 });
    const list = new ListGroups(deps);
    expect((await list.execute({ actingRole: "admin", actingUserId: ADMIN, tenantId: T })).map((g) => g.name)).toEqual(["A", "B"]);
    expect((await list.execute({ actingRole: "member", actingUserId: U1, tenantId: T })).map((g) => g.name)).toEqual(["A"]);
    expect(await list.execute({ actingRole: "member", actingUserId: U2, tenantId: T })).toEqual([]);
  });

  it("mineOnly narrows an admin to their own groups too", async () => {
    const { deps } = setup();
    await new CreateGroup(deps).execute({ ...acting, name: "A" });
    expect(await new ListGroups(deps).execute({ actingRole: "admin", actingUserId: ADMIN, tenantId: T, mineOnly: true })).toEqual([]);
  });
});

describe("ListMemberGroupIds", () => {
  it("hands the directory staleness limit to the repository", async () => {
    const { repo, calls } = fakeRepo();
    await new ListMemberGroupIds({ groups: repo, directoryMaxStalenessMs: 86_400_000 }).execute({ tenantId: T, userId: U1 });
    expect(calls.staleness).toEqual([86_400_000]);
  });

  it("propagates a repository failure so the identity bridge can fail closed", async () => {
    const { repo } = fakeRepo();
    repo.listGroupIdsForUser = () => Promise.reject(new Error("db down"));
    await expect(new ListMemberGroupIds({ groups: repo }).execute({ tenantId: T, userId: U1 })).rejects.toThrow("db down");
  });
});

describe("agent-notes bridge reads (G3)", () => {
  it("ListMemberGroups names only the member's own live groups, and a removal or delete shows on the very next call", async () => {
    const { deps } = setup();
    const a = await new CreateGroup(deps).execute({ ...acting, name: "Alpha" });
    const b = await new CreateGroup(deps).execute({ ...acting, name: "Beta" });
    await new AddGroupMember(deps).execute({ ...acting, groupId: a.id, userId: U1 });
    await new AddGroupMember(deps).execute({ ...acting, groupId: b.id, userId: U2 });
    const lookup = new ListMemberGroups({ groups: deps.groups });
    expect(await lookup.execute({ tenantId: T, userId: U1 })).toEqual([{ id: a.id, name: "Alpha" }]);
    expect(await lookup.execute({ tenantId: T, userId: U2 })).toEqual([{ id: b.id, name: "Beta" }]);
    await new RemoveGroupMember(deps).execute({ ...acting, groupId: a.id, userId: U1 });
    expect(await lookup.execute({ tenantId: T, userId: U1 })).toEqual([]);
    expect(await lookup.execute({ tenantId: "22222222-2222-2222-2222-222222222222", userId: U2 })).toEqual([]);
  });

  it("ExistingGroupIds answers only ids of live groups of that tenant, never another tenant's, and nothing for an empty ask", async () => {
    const { deps } = setup();
    const a = await new CreateGroup(deps).execute({ ...acting, name: "Alpha" });
    const gone = await new CreateGroup(deps).execute({ ...acting, name: "Gone" });
    await new DeleteGroup(deps).execute({ ...acting, groupId: gone.id });
    const existing = new ExistingGroupIds({ groups: deps.groups });
    expect(await existing.execute({ tenantId: T, groupIds: [a.id, gone.id, "zzz"] })).toEqual([a.id]);
    expect(await existing.execute({ tenantId: "22222222-2222-2222-2222-222222222222", groupIds: [a.id] })).toEqual([]);
    expect(await existing.execute({ tenantId: T, groupIds: [] })).toEqual([]);
  });
});
