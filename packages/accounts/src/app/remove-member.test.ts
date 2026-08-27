// Unit test for RemoveMember (rule-testing rule 4 — faked
// UserRepository/SessionStore ports). Covers the LastAdminError guard's both
// branches PLUS "target is not an admin at all" (succeeds, no admin-count
// check needed), per spec-accounts.md's Testing implications.

import { describe, expect, it } from "vitest";

import { ForbiddenError, LastAdminError } from "../domain/errors.js";
import { RemoveMember } from "./remove-member.js";
import { TENANT_ID, fakeSessionStore, fakeUserRepository, makeUser } from "./test-support.js";

describe("RemoveMember.execute", () => {
  it("rejects a member acting user", async () => {
    const userRepository = fakeUserRepository({
      activeUsers: [makeUser("admin-1", "admin"), makeUser("user-2", "member")],
    });
    const useCase = new RemoveMember({ userRepository, sessionStore: fakeSessionStore() });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: TENANT_ID, targetUserId: "user-2" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(userRepository.statusUpdates).toEqual([]);
  });

  it("throws LastAdminError when removing the only admin", async () => {
    const userRepository = fakeUserRepository({
      activeUsers: [makeUser("admin-1", "admin"), makeUser("user-2", "member")],
    });
    const sessionStore = fakeSessionStore();
    const useCase = new RemoveMember({ userRepository, sessionStore });

    await expect(
      useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "admin-1" }),
    ).rejects.toBeInstanceOf(LastAdminError);
    expect(userRepository.statusUpdates).toEqual([]);
    expect(sessionStore.revokedForUsers).toEqual([]);
  });

  it("succeeds removing an admin when another admin remains", async () => {
    const userRepository = fakeUserRepository({
      activeUsers: [makeUser("admin-1", "admin"), makeUser("admin-2", "admin"), makeUser("user-3", "member")],
    });
    const sessionStore = fakeSessionStore();
    const useCase = new RemoveMember({ userRepository, sessionStore });

    await useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "admin-1" });

    expect(userRepository.statusUpdates).toEqual([{ tenantId: TENANT_ID, id: "admin-1", status: "suspended" }]);
    expect(sessionStore.revokedForUsers).toEqual(["admin-1"]);
  });

  it("succeeds removing a target that is not an admin at all, with no admin-count check needed", async () => {
    const userRepository = fakeUserRepository({
      activeUsers: [makeUser("admin-1", "admin"), makeUser("user-2", "member")],
    });
    const sessionStore = fakeSessionStore();
    const useCase = new RemoveMember({ userRepository, sessionStore });

    await useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-2" });

    expect(userRepository.statusUpdates).toEqual([{ tenantId: TENANT_ID, id: "user-2", status: "suspended" }]);
    expect(sessionStore.revokedForUsers).toEqual(["user-2"]);
  });
});
