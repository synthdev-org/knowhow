// SyncDirectoryGroups over fakes at the ports only (rule-testing rule 4): the directory port and the repository.
import { describe, expect, it, vi } from "vitest";
import type { GroupDirectoryPort } from "@knowhow/tier1-ports";

import { NoOpGroupDirectoryPort } from "../domain/group-directory-noop.js";
import type { GroupRepository } from "../domain/group-repository.js";
import type { User } from "../domain/user.js";
import { SyncDirectoryGroups } from "./sync-directory-groups.js";

const T = "11111111-1111-1111-1111-111111111111";
const U = "22222222-2222-2222-2222-222222222222";

function setup(over: { directory?: GroupDirectoryPort; user?: Partial<User> | null; apply?: GroupRepository["applyDirectorySnapshot"]; timeoutMs?: number } = {}) {
  const apply = vi.fn(over.apply ?? (async () => ({ added: 2, removed: 1, refreshed: 0, ignored: 0 })));
  const outcome = vi.fn();
  const changed = vi.fn();
  const warn = vi.fn();
  const directory = over.directory ?? { listUserGroups: async () => ({ ok: true, groups: [{ externalId: "e1", name: " Eng " }] }) };
  const user = over.user === null ? null : ({ id: U, tenantId: T, email: "a@x.test", status: "active", ...over.user } as User);
  const sync = new SyncDirectoryGroups({ directory, groups: { applyDirectorySnapshot: apply }, userRepository: { findById: async () => user }, outcome, changed, warn, timeoutMs: over.timeoutMs ?? 20 });
  return { sync, apply, outcome, changed, warn };
}

describe("SyncDirectoryGroups", () => {
  it("applies a valid snapshot (names trimmed, ids deduplicated) and counts directory adds and removes", async () => {
    const { sync, apply, outcome, changed } = setup({ directory: { listUserGroups: async () => ({ ok: true, groups: [{ externalId: "e1", name: " Eng " }, { externalId: "e1", name: "dup" }] }) } });
    await expect(sync.execute({ tenantId: T, userId: U })).resolves.toBe("synced");
    expect(apply).toHaveBeenCalledWith({ tenantId: T, userId: U, groups: [{ externalId: "e1", name: "Eng" }], maxGroupsPerMember: 50 });
    expect(outcome).toHaveBeenCalledWith("synced");
    expect(changed.mock.calls.map((c) => c[0])).toEqual(["member_add", "member_add", "member_remove"]);
  });

  it("passes the email the directory needs, from the host's user row, never from the caller", async () => {
    const listUserGroups = vi.fn(async () => ({ ok: true as const, groups: [] }));
    await setup({ directory: { listUserGroups } }).sync.execute({ tenantId: T, userId: U });
    expect(listUserGroups).toHaveBeenCalledWith({ tenantId: T, userId: U, email: "a@x.test" });
  });

  it.each([
    ["a throw", { listUserGroups: async () => { throw new Error("idp down"); } }, "error"],
    ["a synchronous throw", { listUserGroups: () => { throw new Error("sync boom"); } }, "error"],
    ["ok:false", { listUserGroups: async () => ({ ok: false as const, reason: "unavailable" as const }) }, "unavailable"],
    ["a hang (timeout)", { listUserGroups: () => new Promise<never>(() => {}) }, "timeout"],
    ["the no-op default", NoOpGroupDirectoryPort, "unavailable"],
  ])("%s changes nothing and never throws", async (_n, directory, want) => {
    const { sync, apply, changed, outcome } = setup({ directory: directory as GroupDirectoryPort });
    await expect(sync.execute({ tenantId: T, userId: U })).resolves.toBe(want);
    expect(apply).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(outcome).toHaveBeenCalledWith(want);
  });

  it.each([
    ["null", null],
    ["a string", "yes"],
    ["ok without groups", { ok: true }],
    ["groups not an array", { ok: true, groups: "x" }],
    ["an empty external id", { ok: true, groups: [{ externalId: "", name: "n" }] }],
    ["a non-string external id", { ok: true, groups: [{ externalId: 5, name: "n" }] }],
    ["a blank name", { ok: true, groups: [{ externalId: "e", name: "  " }] }],
    ["a control character in the name", { ok: true, groups: [{ externalId: "e", name: "a\u0000b" }] }],
    ["an over-long name", { ok: true, groups: [{ externalId: "e", name: "x".repeat(81) }] }],
    ["an over-long external id", { ok: true, groups: [{ externalId: "e".repeat(201), name: "n" }] }],
    ["more than 200 groups", { ok: true, groups: Array.from({ length: 201 }, (_, i) => ({ externalId: `e${i}`, name: `n${i}` })) }],
    ["one bad entry among good ones (the whole snapshot is rejected)", { ok: true, groups: [{ externalId: "a", name: "A" }, { externalId: "b" }] }],
  ])("rejects a malformed answer (%s) without touching memberships", async (_n, answer) => {
    const { sync, apply, outcome } = setup({ directory: { listUserGroups: async () => answer as never } });
    await expect(sync.execute({ tenantId: T, userId: U })).resolves.toBe("malformed");
    expect(apply).not.toHaveBeenCalled();
    expect(outcome).toHaveBeenCalledWith("malformed");
  });

  it("an empty snapshot is valid and is how a directory removes every membership", async () => {
    const { sync, apply } = setup({ directory: { listUserGroups: async () => ({ ok: true, groups: [] }) } });
    await expect(sync.execute({ tenantId: T, userId: U })).resolves.toBe("synced");
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ groups: [] }));
  });

  it.each([["an absent user", null], ["a suspended user", { status: "suspended" as const }], ["a user of another tenant", { tenantId: "99999999-9999-9999-9999-999999999999" }]])("skips %s without calling the directory", async (_n, user) => {
    const listUserGroups = vi.fn();
    const { sync, apply, outcome } = setup({ directory: { listUserGroups }, user: user as Partial<User> | null });
    await expect(sync.execute({ tenantId: T, userId: U })).resolves.toBe("skipped_inactive");
    expect(listUserGroups).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(outcome).toHaveBeenCalledWith("skipped_inactive");
  });

  it("a repository failure is an error outcome, logged without group or user content", async () => {
    const { sync, warn, outcome } = setup({ apply: async () => { throw new Error("db down"); } });
    await expect(sync.execute({ tenantId: T, userId: U })).resolves.toBe("error");
    expect(outcome).toHaveBeenCalledWith("error");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Eng");
  });
});
