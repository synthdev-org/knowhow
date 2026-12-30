import { describe, expect, it, vi } from "vitest";

import { createMemberGroups } from "./member-groups.js";

const G = "11111111-1111-1111-1111-111111111111";

describe("createMemberGroups", () => {
  it("delegates to the live read on every call (never memoised)", async () => {
    const read = { execute: vi.fn(async () => [G]) };
    const m = createMemberGroups(read);
    expect(await m.groupIdsFor("t", "u")).toEqual([G]);
    expect(await m.groupIdsFor("t", "u")).toEqual([G]);
    expect(read.execute).toHaveBeenCalledTimes(2);
    expect(read.execute).toHaveBeenCalledWith({ tenantId: "t", userId: "u" });
  });

  it("isMember is true only for a group in the live set", async () => {
    const m = createMemberGroups({ execute: async () => [G] });
    expect(await m.isMember("t", "u", G)).toBe(true);
    expect(await m.isMember("t", "u", "22222222-2222-2222-2222-222222222222")).toBe(false);
  });

  it("a failing read rejects (callers fail closed), it is not swallowed into a wider answer", async () => {
    const m = createMemberGroups({ execute: async () => { throw new Error("db"); } });
    await expect(m.groupIdsFor("t", "u")).rejects.toThrow("db");
    await expect(m.isMember("t", "u", G)).rejects.toThrow("db");
  });

  it("groupsOf and existing: empty when the reader is not wired, and nothing else is called", async () => {
    const existingGroupIds = { execute: vi.fn(async () => [G]) };
    const bare = createMemberGroups({ execute: async () => [G] }, { existingGroupIds: undefined });
    expect(await bare.groupsOf("t", "u")).toEqual([]);
    expect([...(await bare.existing("t", [G]))]).toEqual([]);
    expect(existingGroupIds.execute).not.toHaveBeenCalled();
  });

  it("groupsOf and existing delegate live, existing skips the read for an empty id list, failures reject", async () => {
    const memberGroups = { execute: vi.fn(async () => [{ id: G, name: "g" }]) };
    const existingGroupIds = { execute: vi.fn(async () => [G]) };
    const m = createMemberGroups({ execute: async () => [G] }, { memberGroups, existingGroupIds });
    expect(await m.groupsOf("t", "u")).toEqual([{ id: G, name: "g" }]);
    expect([...(await m.existing("t", [G]))]).toEqual([G]);
    expect([...(await m.existing("t", []))]).toEqual([]);
    expect(existingGroupIds.execute).toHaveBeenCalledTimes(1);
    const down = createMemberGroups({ execute: async () => [] }, { existingGroupIds: { execute: async () => { throw new Error("db"); } } });
    await expect(down.existing("t", [G])).rejects.toThrow("db");
  });
});
