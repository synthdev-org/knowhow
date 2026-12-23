// Unit tests for IssueAgentKey / ListAgentKeys / RevokeAgentKey / RevokeAllAgentKeysForUser
// (spec-agent-notes.md D13/D14/R9a) with faked identity ports (rule-testing rule 4).

import { AgentKeyLimitReachedError, type AgentKeyIssuer, type AgentKeyLister, type AgentKeyRevoker, type AgentKeySummary, type AgentKeyUserRevoker } from "@knowhow/identity";
import { describe, expect, it, vi } from "vitest";

import { ForbiddenError, ValidationError } from "../domain/errors.js";
import type { User } from "../domain/user.js";
import type { UserRepository } from "../domain/user-repository.js";
import { IssueAgentKey } from "./issue-agent-key.js";
import { ListAgentKeys } from "./list-agent-keys.js";
import { RevokeAgentKey } from "./revoke-agent-key.js";
import { RevokeAllAgentKeysForUser } from "./revoke-all-agent-keys-for-user.js";
import { TENANT_ID, fakeUserRepository, makeUser } from "./test-support.js";

const RAW_TOKEN = "knk_raw-token-value";

function summary(id: string, userId: string): AgentKeySummary {
  return { id, tenantId: TENANT_ID, userId, displayName: userId, status: "active", createdAt: "2026-12-01T00:00:00.000Z", expiresAt: "2027-03-01T00:00:00.000Z", lastUsedAt: null };
}

function fakeIssuer(): AgentKeyIssuer & { inputs: Array<{ displayName: string; userId: string }> } {
  const inputs: Array<{ displayName: string; userId: string }> = [];
  return {
    inputs,
    issue: async (input) => {
      inputs.push({ displayName: input.displayName, userId: input.userId });
      return { id: "key-1", token: RAW_TOKEN, tenantId: input.tenantId, userId: input.userId, displayName: input.displayName, expiresAt: "2027-03-01T00:00:00.000Z" };
    },
  };
}

function fakeRevoker(): AgentKeyRevoker & { revoked: string[] } {
  const revoked: string[] = [];
  return { revoked, revoke: async ({ keyId }) => void revoked.push(keyId) };
}

function fakeLister(keys: AgentKeySummary[]): AgentKeyLister & { calls: Array<{ userId?: string }> } {
  const calls: Array<{ userId?: string }> = [];
  return {
    calls,
    list: async ({ userId }) => {
      calls.push({ userId });
      return userId === undefined ? keys : keys.filter((k) => k.userId === userId);
    },
  };
}

describe("IssueAgentKey", () => {
  const member = makeUser("user-2", "member");

  it("issues for the acting member with the default display name and returns the raw token", async () => {
    const issuer = fakeIssuer();
    const useCase = new IssueAgentKey({ agentKeyIssuer: issuer, agentKeyRevoker: fakeRevoker(), userRepository: fakeUserRepository({ activeUsers: [member] }) });
    const issued = await useCase.execute({ actingRole: "member", actingUserId: "user-2", tenantId: TENANT_ID });
    expect(issued.token).toBe(RAW_TOKEN);
    expect(issuer.inputs).toEqual([{ userId: "user-2", displayName: "user-2" }]);
  });

  it("uses a supplied, validated display name", async () => {
    const issuer = fakeIssuer();
    const useCase = new IssueAgentKey({ agentKeyIssuer: issuer, agentKeyRevoker: fakeRevoker(), userRepository: fakeUserRepository({ activeUsers: [member] }) });
    await useCase.execute({ actingRole: "member", actingUserId: "user-2", tenantId: TENANT_ID, displayName: "Ada" });
    expect(issuer.inputs[0]?.displayName).toBe("Ada");
  });

  it("rejects an invalid display name before issuing anything", async () => {
    const issuer = fakeIssuer();
    const useCase = new IssueAgentKey({ agentKeyIssuer: issuer, agentKeyRevoker: fakeRevoker(), userRepository: fakeUserRepository({ activeUsers: [member] }) });
    await expect(useCase.execute({ actingRole: "member", actingUserId: "user-2", tenantId: TENANT_ID, displayName: "a\nb" })).rejects.toBeInstanceOf(ValidationError);
    expect(issuer.inputs).toEqual([]);
  });

  it("refuses a suspended user without issuing", async () => {
    const issuer = fakeIssuer();
    const useCase = new IssueAgentKey({ agentKeyIssuer: issuer, agentKeyRevoker: fakeRevoker(), userRepository: fakeUserRepository({ activeUsers: [{ ...member, status: "suspended" }] }) });
    await expect(useCase.execute({ actingRole: "member", actingUserId: "user-2", tenantId: TENANT_ID })).rejects.toBeInstanceOf(ForbiddenError);
    expect(issuer.inputs).toEqual([]);
  });

  it("revokes the just-issued key and refuses when the user is suspended between the insert and the re-check", async () => {
    const reads: Array<User | null> = [member, { ...member, status: "suspended" }];
    const userRepository = { ...fakeUserRepository({}), findById: async () => reads.shift() ?? null } as UserRepository;
    const revoker = fakeRevoker();
    const useCase = new IssueAgentKey({ agentKeyIssuer: fakeIssuer(), agentKeyRevoker: revoker, userRepository });
    const error = await useCase.execute({ actingRole: "member", actingUserId: "user-2", tenantId: TENANT_ID }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(revoker.revoked).toEqual(["key-1"]);
    expect(JSON.stringify(error)).not.toContain(RAW_TOKEN);
  });

  it("propagates the two-key limit error", async () => {
    const issuer: AgentKeyIssuer = { issue: async () => { throw new AgentKeyLimitReachedError(); } };
    const useCase = new IssueAgentKey({ agentKeyIssuer: issuer, agentKeyRevoker: fakeRevoker(), userRepository: fakeUserRepository({ activeUsers: [member] }) });
    await expect(useCase.execute({ actingRole: "member", actingUserId: "user-2", tenantId: TENANT_ID })).rejects.toBeInstanceOf(AgentKeyLimitReachedError);
  });

  it("never writes the raw token to the logs", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const useCase = new IssueAgentKey({ agentKeyIssuer: fakeIssuer(), agentKeyRevoker: fakeRevoker(), userRepository: fakeUserRepository({ activeUsers: [member] }) });
    await useCase.execute({ actingRole: "member", actingUserId: "user-2", tenantId: TENANT_ID });
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    spies.forEach((s) => s.mockRestore());
    expect(logged).toContain("key-1");
    expect(logged).not.toContain(RAW_TOKEN);
  });
});

describe("ListAgentKeys", () => {
  const keys = [summary("k-a", "user-a"), summary("k-b", "user-b")];

  it("lists only the member's own keys", async () => {
    const lister = fakeLister(keys);
    const result = await new ListAgentKeys({ agentKeyLister: lister }).execute({ actingRole: "member", actingUserId: "user-a", tenantId: TENANT_ID });
    expect(result.map((k) => k.id)).toEqual(["k-a"]);
    expect(lister.calls).toEqual([{ userId: "user-a" }]);
  });

  it("lists every key of the tenant for an admin", async () => {
    const result = await new ListAgentKeys({ agentKeyLister: fakeLister(keys) }).execute({ actingRole: "admin", actingUserId: "user-z", tenantId: TENANT_ID });
    expect(result.map((k) => k.id)).toEqual(["k-a", "k-b"]);
  });
});

describe("RevokeAgentKey", () => {
  const keys = [summary("k-a", "user-a"), summary("k-b", "user-b")];

  it("lets a member revoke their own key", async () => {
    const revoker = fakeRevoker();
    await new RevokeAgentKey({ agentKeyRevoker: revoker, agentKeyLister: fakeLister(keys) }).execute({ actingRole: "member", actingUserId: "user-a", tenantId: TENANT_ID, keyId: "k-a" });
    expect(revoker.revoked).toEqual(["k-a"]);
  });

  it("forbids a member revoking another member's key, and an unknown key, without revoking", async () => {
    const revoker = fakeRevoker();
    const useCase = new RevokeAgentKey({ agentKeyRevoker: revoker, agentKeyLister: fakeLister(keys) });
    await expect(useCase.execute({ actingRole: "member", actingUserId: "user-a", tenantId: TENANT_ID, keyId: "k-b" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(useCase.execute({ actingRole: "member", actingUserId: "user-a", tenantId: TENANT_ID, keyId: "nope" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(revoker.revoked).toEqual([]);
  });

  it("lets an admin revoke any key", async () => {
    const revoker = fakeRevoker();
    await new RevokeAgentKey({ agentKeyRevoker: revoker, agentKeyLister: fakeLister(keys) }).execute({ actingRole: "admin", actingUserId: "user-z", tenantId: TENANT_ID, keyId: "k-b" });
    expect(revoker.revoked).toEqual(["k-b"]);
  });
});

describe("RevokeAllAgentKeysForUser", () => {
  function fakeUserRevoker(): AgentKeyUserRevoker & { users: string[] } {
    const users: string[] = [];
    return { users, revokeAllForUser: async ({ userId }) => void users.push(userId) };
  }

  it("revokes every key of the target for an admin", async () => {
    const revoker = fakeUserRevoker();
    await new RevokeAllAgentKeysForUser({ agentKeyUserRevoker: revoker }).execute({ actingRole: "admin", tenantId: TENANT_ID, targetUserId: "user-a" });
    expect(revoker.users).toEqual(["user-a"]);
  });

  it("forbids a member", async () => {
    const revoker = fakeUserRevoker();
    await expect(new RevokeAllAgentKeysForUser({ agentKeyUserRevoker: revoker }).execute({ actingRole: "member", tenantId: TENANT_ID, targetUserId: "user-a" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(revoker.users).toEqual([]);
  });
});
