import { describe, expect, it, vi } from "vitest";

import { createMemberGroups } from "./member-groups.js";

const G = "11111111-1111-1111-1111-111111111111";

describe("createMemberGroups", () => {
  it("groups off: no groups, not a member, and the group tables are never read", async () => {
    const read = { execute: vi.fn(async () => [G]) };
    const m = createMemberGroups(read, false);
    expect(await m.groupIdsFor("t", "u")).toEqual([]);
    expect(await m.isMember("t", "u", G)).toBe(false);
    expect(read.execute).not.toHaveBeenCalled();
  });

  it("groups on: delegates to the live read on every call (never memoised)", async () => {
    const read = { execute: vi.fn(async () => [G]) };
    const m = createMemberGroups(read, true);
    expect(await m.groupIdsFor("t", "u")).toEqual([G]);
    expect(await m.groupIdsFor("t", "u")).toEqual([G]);
    expect(read.execute).toHaveBeenCalledTimes(2);
    expect(read.execute).toHaveBeenCalledWith({ tenantId: "t", userId: "u" });
  });

  it("isMember is true only for a group in the live set", async () => {
    const m = createMemberGroups({ execute: async () => [G] }, true);
    expect(await m.isMember("t", "u", G)).toBe(true);
    expect(await m.isMember("t", "u", "22222222-2222-2222-2222-222222222222")).toBe(false);
  });

  it("a failing read rejects (callers fail closed), it is not swallowed into a wider answer", async () => {
    const m = createMemberGroups({ execute: async () => { throw new Error("db"); } }, true);
    await expect(m.groupIdsFor("t", "u")).rejects.toThrow("db");
    await expect(m.isMember("t", "u", G)).rejects.toThrow("db");
  });

  it("groupsOf and existing: empty when groups are off or the reader is absent, and the readers are never called", async () => {
    const memberGroups = { execute: vi.fn(async () => [{ id: G, name: "g" }]) };
    const existingGroupIds = { execute: vi.fn(async () => [G]) };
    const off = createMemberGroups({ execute: async () => [G] }, false, { memberGroups, existingGroupIds });
    expect(await off.groupsOf("t", "u")).toEqual([]);
    expect([...(await off.existing("t", [G]))]).toEqual([]);
    const bare = createMemberGroups({ execute: async () => [G] }, true);
    expect(await bare.groupsOf("t", "u")).toEqual([]);
    expect([...(await bare.existing("t", [G]))]).toEqual([]);
    expect(memberGroups.execute).not.toHaveBeenCalled();
    expect(existingGroupIds.execute).not.toHaveBeenCalled();
  });

  it("groups on: groupsOf and existing delegate live, existing skips the read for an empty id list, failures reject", async () => {
    const memberGroups = { execute: vi.fn(async () => [{ id: G, name: "g" }]) };
    const existingGroupIds = { execute: vi.fn(async () => [G]) };
    const m = createMemberGroups({ execute: async () => [G] }, true, { memberGroups, existingGroupIds });
    expect(await m.groupsOf("t", "u")).toEqual([{ id: G, name: "g" }]);
    expect([...(await m.existing("t", [G]))]).toEqual([G]);
    expect([...(await m.existing("t", []))]).toEqual([]);
    expect(existingGroupIds.execute).toHaveBeenCalledTimes(1);
    const down = createMemberGroups({ execute: async () => [] }, true, { existingGroupIds: { execute: async () => { throw new Error("db"); } } });
    await expect(down.existing("t", [G])).rejects.toThrow("db");
  });
});
