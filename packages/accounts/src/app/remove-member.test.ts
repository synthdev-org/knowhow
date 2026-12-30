// Unit test for RemoveMember (rule-testing rule 4 — faked
// UserRepository/SessionStore ports). Covers the LastAdminError guard's both
// branches PLUS "target is not an admin at all" (succeeds, no admin-count
// check needed), per spec-accounts.md's Testing implications.

import { describe, expect, it, vi } from "vitest";

import { AgentKeyRevokeAllFailedError, ForbiddenError, LastAdminError, MemberNotePurgeFailedError, MemberNotePurgeIncompleteError } from "../domain/errors.js";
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

  describe("private note purge (R15)", () => {
    const roster = () => [makeUser("admin-1", "admin"), makeUser("user-2", "member")];
    const mk = (purgeMemberNotes?: { execute: (i: { tenantId: string; targetUserId: string }) => Promise<void> }, extra: object = {}) => {
      const userRepository = fakeUserRepository({ activeUsers: roster() });
      const sessionStore = fakeSessionStore();
      const useCase = new RemoveMember({ userRepository, sessionStore, ...(purgeMemberNotes && { purgeMemberNotes }), ...extra });
      return { userRepository, sessionStore, useCase };
    };
    const run = (u: RemoveMember) => u.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-2" });

    it("suspends first, then purges the removed member's notes alongside the other revocations", async () => {
      const order: string[] = [];
      const purge = { execute: vi.fn(async () => { order.push("purge"); }) };
      const { userRepository, useCase } = mk(purge);
      const spy = vi.spyOn(userRepository, "updateStatus").mockImplementation(async () => { order.push("suspend"); });
      await run(useCase);
      expect(spy).toHaveBeenCalled();
      expect(order).toEqual(["suspend", "purge"]);
      expect(purge.execute).toHaveBeenCalledWith({ tenantId: TENANT_ID, targetUserId: "user-2" });
    });

    it("purges only after the agent keys are revoked (S2: no key-authorised write can outrun the purge)", async () => {
      const order: string[] = [];
      const revokeAgentKeys = { execute: vi.fn(async () => { await new Promise((r) => setTimeout(r, 5)); order.push("keys"); }) };
      const { useCase } = mk({ execute: async () => { order.push("purge"); } }, { revokeAgentKeys });
      await run(useCase);
      expect(order).toEqual(["keys", "purge"]);
    });

    it("on purge failure still revokes keys and sessions, counts it and throws the typed error", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const failures = { add: vi.fn() };
      const revokeAgentKeys = { execute: vi.fn(async () => {}) };
      const { sessionStore, useCase } = mk({ execute: async () => { throw new Error("inbox down"); } }, { memberNotePurgeFailures: failures, revokeAgentKeys });
      await expect(run(useCase)).rejects.toBeInstanceOf(MemberNotePurgeFailedError);
      expect(sessionStore.revokedForUsers).toEqual(["user-2"]);
      expect(revokeAgentKeys.execute).toHaveBeenCalledTimes(1);
      expect(failures.add).toHaveBeenCalledWith(1);
    });

    it("counts the purge failure even when the key revoke also fails", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const failures = { add: vi.fn() };
      const { useCase } = mk({ execute: async () => { throw new Error("x"); } }, { memberNotePurgeFailures: failures, revokeAgentKeys: { execute: async () => { throw new Error("y"); } } });
      await expect(run(useCase)).rejects.toBeInstanceOf(AgentKeyRevokeAllFailedError);
      expect(failures.add).toHaveBeenCalledWith(1);
    });

    it("repeating the removal after a purge failure succeeds once the purge works", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let calls = 0;
      const { useCase } = mk({ execute: async () => { if (++calls === 1) throw new Error("blip"); } });
      await expect(run(useCase)).rejects.toBeInstanceOf(MemberNotePurgeFailedError);
      await expect(run(useCase)).resolves.toBeUndefined();
    });

    it("counts the cleanup result: ok, partial (incomplete, logged with the count), error, and skipped_flag_off", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const removed = { add: vi.fn() };
      await run(mk({ execute: async () => {} }, { memberRemoved: removed }).useCase);
      await expect(run(mk({ execute: async () => { throw new MemberNotePurgeIncompleteError(4); } }, { memberRemoved: removed }).useCase)).rejects.toBeInstanceOf(MemberNotePurgeFailedError);
      await expect(run(mk({ execute: async () => { throw new Error("secret-conn-string"); } }, { memberRemoved: removed }).useCase)).rejects.toBeInstanceOf(MemberNotePurgeFailedError);
      await run(mk(undefined, { memberRemoved: removed }).useCase);
      expect(removed.add.mock.calls).toEqual([
        [1, { notes_cleanup: "ok" }], [1, { notes_cleanup: "partial" }], [1, { notes_cleanup: "error" }], [1, { notes_cleanup: "skipped_flag_off" }],
      ]);
      expect(warn).toHaveBeenCalledWith("accounts.member_removed_cleanup_incomplete", { tenantId: TENANT_ID, memberId: "user-2", outcome: "partial", requested: 4, remaining: true });
      expect(warn).toHaveBeenCalledWith("accounts.member_removed_cleanup_incomplete", { tenantId: TENANT_ID, memberId: "user-2", outcome: "error" });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-conn-string");
    });

    it("with the dep absent (flag off) removal is unchanged", async () => {
      const { sessionStore, useCase } = mk();
      await expect(run(useCase)).resolves.toBeUndefined();
      expect(sessionStore.revokedForUsers).toEqual(["user-2"]);
    });
  });

  describe("group memberships (plan-memory-groups.md D4)", () => {
    it("drops the member's memberships in the same removal", async () => {
      const userRepository = fakeUserRepository({ activeUsers: [makeUser("admin-1", "admin"), makeUser("user-2", "member")] });
      const deleteMembershipsForUser = vi.fn().mockResolvedValue(2);
      await new RemoveMember({ userRepository, sessionStore: fakeSessionStore(), groupMemberships: { deleteMembershipsForUser } }).execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-2" });
      expect(deleteMembershipsForUser).toHaveBeenCalledWith(TENANT_ID, "user-2");
    });

    it("does not touch memberships when the last-admin guard refuses the removal", async () => {
      const userRepository = fakeUserRepository({ activeUsers: [makeUser("admin-1", "admin")] });
      const deleteMembershipsForUser = vi.fn();
      await expect(new RemoveMember({ userRepository, sessionStore: fakeSessionStore(), groupMemberships: { deleteMembershipsForUser } }).execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "admin-1" })).rejects.toBeInstanceOf(LastAdminError);
      expect(deleteMembershipsForUser).not.toHaveBeenCalled();
    });

    it("a failing membership delete still revokes sessions and keys, then reports the failure so a retry finishes", async () => {
      const userRepository = fakeUserRepository({ activeUsers: [makeUser("admin-1", "admin"), makeUser("user-2", "member")] });
      const sessionStore = fakeSessionStore();
      const revokeAgentKeys = { execute: vi.fn().mockResolvedValue(undefined) };
      const useCase = new RemoveMember({ userRepository, sessionStore, revokeAgentKeys, groupMemberships: { deleteMembershipsForUser: () => Promise.reject(new Error("db blip")) } });
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await expect(useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-2" })).rejects.toThrow("db blip");
      errors.mockRestore();
      expect(sessionStore.revokedForUsers).toEqual(["user-2"]);
      expect(revokeAgentKeys.execute).toHaveBeenCalledTimes(1);
    });
  });
});
