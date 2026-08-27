// Unit test for ChangeRole (rule-testing rule 4 — faked UserRepository
// port). Covers the LastAdminError guard's both branches per
// spec-accounts.md's Testing implications.

import { describe, expect, it } from "vitest";

import { ForbiddenError, LastAdminError } from "../domain/errors.js";
import { ChangeRole } from "./change-role.js";
import { TENANT_ID, fakeUserRepository, makeUser } from "./test-support.js";

describe("ChangeRole.execute", () => {
  it("rejects a member acting user", async () => {
    const userRepository = fakeUserRepository({
      activeUsers: [makeUser("admin-1", "admin"), makeUser("user-2", "member")],
    });
    const useCase = new ChangeRole({ userRepository });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: TENANT_ID, targetUserId: "user-2", newRole: "admin" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(userRepository.roleUpdates).toEqual([]);
  });

  it("throws LastAdminError when demoting the only admin to member", async () => {
    const userRepository = fakeUserRepository({
      activeUsers: [makeUser("admin-1", "admin"), makeUser("user-2", "member")],
    });
    const useCase = new ChangeRole({ userRepository });

    await expect(
      useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "admin-1", newRole: "member" }),
    ).rejects.toBeInstanceOf(LastAdminError);
    expect(userRepository.roleUpdates).toEqual([]);
  });

  it("succeeds demoting an admin to member when another admin remains", async () => {
    const userRepository = fakeUserRepository({
      activeUsers: [makeUser("admin-1", "admin"), makeUser("admin-2", "admin"), makeUser("user-3", "member")],
    });
    const useCase = new ChangeRole({ userRepository });

    await useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "admin-1", newRole: "member" });

    expect(userRepository.roleUpdates).toEqual([{ tenantId: TENANT_ID, id: "admin-1", role: "member" }]);
  });

  it("does not run the admin-count check when promoting a member to admin", async () => {
    const userRepository = fakeUserRepository({
      activeUsers: [makeUser("admin-1", "admin"), makeUser("user-2", "member")],
    });
    const useCase = new ChangeRole({ userRepository });

    await useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-2", newRole: "admin" });

    expect(userRepository.roleUpdates).toEqual([{ tenantId: TENANT_ID, id: "user-2", role: "admin" }]);
  });
});
