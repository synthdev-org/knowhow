// Unit test for ListMembers (rule-testing rule 4 — faked UserRepository port).

import { describe, expect, it } from "vitest";

import type { User } from "../domain/user.js";
import { ListMembers } from "./list-members.js";
import { TENANT_ID, fakeUserRepository } from "./test-support.js";

const MEMBER: User = {
  id: "user-1",
  tenantId: TENANT_ID,
  email: "member@acme.test",
  passwordHash: "x",
  role: "member",
  status: "active",
  createdAt: "2026-07-27T00:00:00.000Z",
  updatedAt: "2026-07-27T00:00:00.000Z",
};

const MEMBER_SUMMARY = {
  id: MEMBER.id,
  tenantId: MEMBER.tenantId,
  email: MEMBER.email,
  role: MEMBER.role,
  status: MEMBER.status,
  createdAt: MEMBER.createdAt,
  updatedAt: MEMBER.updatedAt,
};

describe("ListMembers.execute", () => {
  it("allows a member acting user to read the roster", async () => {
    const useCase = new ListMembers({ userRepository: fakeUserRepository({ activeUsers: [MEMBER] }) });

    await expect(useCase.execute({ actingRole: "member", tenantId: TENANT_ID })).resolves.toEqual([MEMBER_SUMMARY]);
  });

  it("allows an admin acting user to read the roster", async () => {
    const useCase = new ListMembers({ userRepository: fakeUserRepository({ activeUsers: [MEMBER] }) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: TENANT_ID })).resolves.toEqual([MEMBER_SUMMARY]);
  });

  it("never includes passwordHash in the returned roster", async () => {
    const useCase = new ListMembers({ userRepository: fakeUserRepository({ activeUsers: [MEMBER] }) });

    const members = await useCase.execute({ actingRole: "admin", tenantId: TENANT_ID });

    for (const member of members) {
      expect(member).not.toHaveProperty("passwordHash");
    }
  });
});
