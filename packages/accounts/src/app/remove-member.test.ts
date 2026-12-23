// Unit test for RemoveMember (rule-testing rule 4 — faked
// UserRepository/SessionStore ports). Covers the LastAdminError guard's both
// branches PLUS "target is not an admin at all" (succeeds, no admin-count
// check needed), per spec-accounts.md's Testing implications.

import { describe, expect, it, vi } from "vitest";

import { AgentKeyRevokeAllFailedError, ForbiddenError, LastAdminError } from "../domain/errors.js";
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

  describe("agent keys (spec-agent-notes.md R9a)", () => {
    const roster = () => [makeUser("admin-1", "admin"), makeUser("user-2", "member")];

    it("revokes the target's agent keys and sessions after suspending", async () => {
      const order: string[] = [];
      const userRepository = fakeUserRepository({ activeUsers: roster() });
      const sessionStore = fakeSessionStore();
      const revokeAgentKeys = { execute: vi.fn(async () => void order.push("keys")) };
      await new RemoveMember({ userRepository, sessionStore, revokeAgentKeys }).execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-2" });
      expect(revokeAgentKeys.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-2" });
      expect(userRepository.statusUpdates).toHaveLength(1);
      expect(sessionStore.revokedForUsers).toEqual(["user-2"]);
    });

    it("still revokes sessions when the key revoke fails, then tells the admin to repeat the removal and counts the failure", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const sessionStore = fakeSessionStore();
      const failures = { add: vi.fn() };
      const useCase = new RemoveMember({
        userRepository: fakeUserRepository({ activeUsers: roster() }),
        sessionStore,
        revokeAgentKeys: { execute: async () => { throw new Error("identity down"); } },
        agentKeyRevokeAllFailures: failures,
      });
      await expect(useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-2" })).rejects.toBeInstanceOf(AgentKeyRevokeAllFailedError);
      expect(sessionStore.revokedForUsers).toEqual(["user-2"]);
      expect(failures.add).toHaveBeenCalledWith(1);
    });

    it("still revokes keys when the session revoke fails, then rethrows the session error", async () => {
      const revokeAgentKeys = { execute: vi.fn(async () => {}) };
      const sessionStore = { ...fakeSessionStore(), revokeAllForUser: async () => { throw new Error("session db down"); } };
      const useCase = new RemoveMember({ userRepository: fakeUserRepository({ activeUsers: roster() }), sessionStore, revokeAgentKeys });
      await expect(useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-2" })).rejects.toThrow("session db down");
      expect(revokeAgentKeys.execute).toHaveBeenCalledTimes(1);
    });

    it("leaves keys alone when the last-admin check refuses the suspension", async () => {
      const revokeAgentKeys = { execute: vi.fn(async () => {}) };
      const useCase = new RemoveMember({ userRepository: fakeUserRepository({ activeUsers: roster() }), sessionStore: fakeSessionStore(), revokeAgentKeys });
      await expect(useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "admin-1" })).rejects.toBeInstanceOf(LastAdminError);
      expect(revokeAgentKeys.execute).not.toHaveBeenCalled();
    });

    it("repeating the removal after a key-revoke failure succeeds once the revoke works", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let calls = 0;
      const revokeAgentKeys = { execute: async () => { if (++calls === 1) throw new Error("blip"); } };
      const useCase = new RemoveMember({ userRepository: fakeUserRepository({ activeUsers: roster() }), sessionStore: fakeSessionStore(), revokeAgentKeys });
      await expect(useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-2" })).rejects.toBeInstanceOf(AgentKeyRevokeAllFailedError);
      await expect(useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-2" })).resolves.toBeUndefined();
    });
  });
});
