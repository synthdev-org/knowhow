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
});
