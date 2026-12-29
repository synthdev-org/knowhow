// Unit tests for AgentKeyResolver (spec-agent-notes.md R6/R7/R9/R9b/D14) with a
// faked store and TenantResolver (rule-testing rule 4) and an injected clock.

import { describe, expect, it, vi } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { AgentKeyRecord, AgentKeyStore } from "../domain/agent-key-store.js";
import { hashAgentKey } from "../domain/hash-token.js";
import { AgentKeyResolver } from "./agent-key-resolver.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const USER_ID = "22222222-2222-2222-2222-222222222222";
const NOW = Date.parse("2026-12-23T00:00:00.000Z");
const TOKEN = "knk_secret-token-value";

const activeRecord: AgentKeyRecord = {
  tenantId: TENANT_ID,
  userId: USER_ID,
  displayName: "Ada Lovelace",
  status: "active",
  expiresAt: "2027-01-01T00:00:00.000Z",
  memoryWrite: false,
};

function setup(record: AgentKeyRecord | null, tenant: TenantResolution = { ok: true, dbTarget: null }, touch: () => Promise<void> = async () => {}) {
  const touches: Array<{ tenantId: string; keyHash: Buffer }> = [];
  const store: AgentKeyStore = {
    findByKeyHash: async () => record,
    touchLastUsed: async (input) => {
      touches.push(input);
      return touch();
    },
  };
  const tenantResolver: TenantResolver = { resolve: async () => tenant };
  const rejected: Array<Record<string, string> | undefined> = [];
  const resolver = new AgentKeyResolver(store, tenantResolver, { add: (_v, attrs) => rejected.push(attrs) }, () => NOW);
  return { resolver, touches, rejected };
}

describe("AgentKeyResolver.resolve", () => {
  it("resolves an active key to a user principal and the snapshotted display name", async () => {
    const { resolver } = setup(activeRecord);
    await expect(resolver.resolve({ kind: "agent_note_key", token: TOKEN })).resolves.toEqual({
      ok: true,
      principal: { tenantId: TENANT_ID, accessLevel: "public", subject: `user:${USER_ID}`, memberId: USER_ID, memoryWrite: false, displayName: "Ada Lovelace" },
      displayName: "Ada Lovelace",
    });
  });

  it("passes the stored memory_write capability through to the principal, false by default", async () => {
    const granted = await setup({ ...activeRecord, memoryWrite: true }).resolver.resolve({ kind: "agent_note_key", token: TOKEN });
    expect(granted).toMatchObject({ ok: true, principal: { memoryWrite: true, displayName: "Ada Lovelace" } });
    const plain = await setup(activeRecord).resolver.resolve({ kind: "agent_note_key", token: TOKEN });
    expect(plain).toMatchObject({ ok: true, principal: { memoryWrite: false } });
  });

  it("touches last_used_at with the token hash on success", async () => {
    const { resolver, touches } = setup(activeRecord);
    await resolver.resolve({ kind: "agent_note_key", token: TOKEN });
    expect(touches).toEqual([{ tenantId: TENANT_ID, keyHash: hashAgentKey(TOKEN) }]);
  });

  it("ignores a failing last_used_at touch (best effort)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { resolver } = setup(activeRecord, undefined, async () => {
      throw new Error("db down");
    });
    const result = await resolver.resolve({ kind: "agent_note_key", token: TOKEN });
    await Promise.resolve();
    expect(result.ok).toBe(true);
    warn.mockRestore();
  });

  it("rejects an unknown key and counts reason unknown", async () => {
    const { resolver, rejected, touches } = setup(null);
    await expect(resolver.resolve({ kind: "agent_note_key", token: TOKEN })).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(rejected).toEqual([{ reason: "unknown" }]);
    expect(touches).toEqual([]);
  });

  it("rejects a revoked key and counts reason revoked", async () => {
    const { resolver, rejected, touches } = setup({ ...activeRecord, status: "revoked" });
    await expect(resolver.resolve({ kind: "agent_note_key", token: TOKEN })).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(rejected).toEqual([{ reason: "revoked" }]);
    expect(touches).toEqual([]);
  });

  it("rejects an expired key (expiry equal to now counts as expired) and counts reason expired", async () => {
    const { resolver, rejected } = setup({ ...activeRecord, expiresAt: new Date(NOW).toISOString() });
    await expect(resolver.resolve({ kind: "agent_note_key", token: TOKEN })).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(rejected).toEqual([{ reason: "expired" }]);
  });

  it("reports tenant_unusable for a suspended tenant", async () => {
    const { resolver, touches } = setup(activeRecord, { ok: false, reason: "suspended" } as TenantResolution);
    await expect(resolver.resolve({ kind: "agent_note_key", token: TOKEN })).resolves.toEqual({ ok: false, reason: "tenant_unusable" });
    expect(touches).toEqual([]);
  });

  it("never looks a token up that lacks the knk_ prefix (an api_key-shaped token)", async () => {
    const lookups: Buffer[] = [];
    const store: AgentKeyStore = { findByKeyHash: async (h) => (lookups.push(h), activeRecord), touchLastUsed: async () => {} };
    const resolver = new AgentKeyResolver(store, { resolve: async () => ({ ok: true, dbTarget: null }) }, { add: () => {} }, () => NOW);
    await expect(resolver.resolve({ kind: "agent_note_key", token: "plain-api-key" })).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(lookups).toEqual([]);
  });

  it.each([
    { kind: "api_key", token: TOKEN },
    { kind: "webhook_token", token: TOKEN },
    { kind: "oauth", token: TOKEN },
  ] as const)("does not resolve a %s credential even when the token looks like a key", async (credential) => {
    const { resolver, rejected } = setup(activeRecord);
    await expect(resolver.resolve(credential)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(rejected).toEqual([]);
  });

  it("counts a resolved key by memory_write, and not a rejected one", async () => {
    const resolved: Array<Record<string, string> | undefined> = [];
    const mk = (record: AgentKeyRecord | null) =>
      new AgentKeyResolver({ findByKeyHash: async () => record, touchLastUsed: async () => {} }, { resolve: async () => ({ ok: true, dbTarget: null }) }, { add: () => {} }, () => NOW, { add: (_v, attrs) => resolved.push(attrs) });
    await mk({ ...activeRecord, memoryWrite: true }).resolve({ kind: "agent_note_key", token: TOKEN });
    await mk(activeRecord).resolve({ kind: "agent_note_key", token: TOKEN });
    await mk({ ...activeRecord, status: "revoked" }).resolve({ kind: "agent_note_key", token: TOKEN });
    expect(resolved).toEqual([{ memory_write: "true" }, { memory_write: "false" }]);
  });

  it("logs a WARN with tenant and user for a revoked or expired key, but nothing for an unknown one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await setup({ ...activeRecord, status: "revoked" }).resolver.resolve({ kind: "agent_note_key", token: TOKEN });
    await setup({ ...activeRecord, expiresAt: new Date(NOW).toISOString() }).resolver.resolve({ kind: "agent_note_key", token: TOKEN });
    await setup(null).resolver.resolve({ kind: "agent_note_key", token: TOKEN });
    const calls = warn.mock.calls;
    warn.mockRestore();
    expect(calls).toEqual([
      ["identity.agent_key_rejected", { reason: "revoked", tenantId: TENANT_ID, userId: USER_ID }],
      ["identity.agent_key_rejected", { reason: "expired", tenantId: TENANT_ID, userId: USER_ID }],
    ]);
  });

  it("never logs the raw token", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    for (const record of [null, { ...activeRecord, status: "revoked" as const }, activeRecord]) {
      await setup(record).resolver.resolve({ kind: "agent_note_key", token: TOKEN });
    }
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    spies.forEach((s) => s.mockRestore());
    expect(logged).not.toContain(TOKEN);
  });
});

describe("AgentKeyResolver group set (plan-memory-groups.md D1/D2)", () => {
  const G1 = "11111111-aaaa-1111-1111-111111111111";
  const G2 = "22222222-bbbb-2222-2222-222222222222";
  const build = (groupIdsFor: () => Promise<readonly string[]>, timeoutMs = 25) => {
    const outcomes: string[] = [];
    const store: AgentKeyStore = { findByKeyHash: async () => activeRecord, touchLastUsed: async () => {} };
    const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
    const resolver = new AgentKeyResolver(store, tenantResolver, { add: () => {} }, () => NOW, undefined, { lookup: { groupIdsFor }, counter: { add: (_v, a) => outcomes.push(a!.outcome!) }, timeoutMs });
    return { resolver, outcomes };
  };
  const groupsOf = async (r: AgentKeyResolver) => {
    const res = await r.resolve({ kind: "agent_note_key", token: TOKEN });
    return res.ok ? res.principal.groupIds : "unresolved";
  };

  it("sets the sorted, deduplicated live set on the principal and counts ok", async () => {
    const lookup = vi.fn(async () => [G2, G1, G2]);
    const { resolver, outcomes } = build(lookup);
    expect(await groupsOf(resolver)).toEqual([G1, G2]);
    expect(lookup).toHaveBeenCalledWith(TENANT_ID, USER_ID);
    expect(outcomes).toEqual(["ok"]);
  });

  it("an empty set is counted empty", async () => {
    const { resolver, outcomes } = build(async () => []);
    expect(await groupsOf(resolver)).toEqual([]);
    expect(outcomes).toEqual(["empty"]);
  });

  it.each([
    ["a throwing lookup", async (): Promise<readonly string[]> => { throw new Error("db down"); }, "error"],
    ["a hung lookup", () => new Promise<readonly string[]>(() => undefined), "timeout"],
    ["a malformed id", async () => [G1, "not-a-uuid"], "invalid"],
    ["an injection-shaped id", async () => [`${G1}'); DROP TABLE x; --`], "invalid"],
    ["a non-array answer", async () => "all" as unknown as readonly string[], "invalid"],
    ["more ids than the hard cap", async () => Array.from({ length: 201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`), "invalid"],
  ])("%s fails closed to an empty set and is counted", async (_l, lookup, outcome) => {
    const { resolver, outcomes } = build(lookup);
    expect(await groupsOf(resolver)).toEqual([]);
    expect(outcomes).toEqual([outcome]);
  });

  it("warns once per minute per outcome with tenant, outcome and error class only, and records a duration per lookup", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const records: number[] = [];
    let now = NOW;
    const store: AgentKeyStore = { findByKeyHash: async () => activeRecord, touchLastUsed: async () => {} };
    const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
    const lookup = { groupIdsFor: async (): Promise<readonly string[]> => { throw new TypeError("secret detail"); } };
    const resolver = new AgentKeyResolver(store, tenantResolver, { add: () => {} }, () => now, undefined, { lookup, duration: { record: (s) => records.push(s) } });
    for (let i = 0; i < 3; i++) await resolver.resolve({ kind: "agent_note_key", token: TOKEN });
    expect(warn.mock.calls.filter((c) => c[0] === "identity.group_lookup_failed")).toEqual([["identity.group_lookup_failed", { tenantId: TENANT_ID, outcome: "error", error_class: "TypeError" }]]);
    expect(records).toHaveLength(3);
    now += 61_000;
    await resolver.resolve({ kind: "agent_note_key", token: TOKEN });
    expect(warn.mock.calls.filter((c) => c[0] === "identity.group_lookup_failed")).toHaveLength(2);
    warn.mockRestore();
  });

  it("still authenticates the key when the lookup fails (a groupless read, never a refusal)", async () => {
    const { resolver } = build(async () => { throw new Error("x"); });
    await expect(resolver.resolve({ kind: "agent_note_key", token: TOKEN })).resolves.toMatchObject({ ok: true, principal: { memberId: USER_ID } });
  });

  it("without a lookup configured the principal carries no group field at all", async () => {
    const { resolver } = setup(activeRecord);
    const res = await resolver.resolve({ kind: "agent_note_key", token: TOKEN });
    expect(res.ok && "groupIds" in res.principal).toBe(false);
  });

  it("an unauthenticated key never reaches the lookup", async () => {
    const lookup = vi.fn(async () => [G1]);
    const store: AgentKeyStore = { findByKeyHash: async () => null, touchLastUsed: async () => {} };
    const r = new AgentKeyResolver(store, { resolve: async () => ({ ok: true, dbTarget: null }) }, { add: () => {} }, () => NOW, undefined, { lookup: { groupIdsFor: lookup } });
    await expect(r.resolve({ kind: "agent_note_key", token: TOKEN })).resolves.toMatchObject({ ok: false });
    expect(lookup).not.toHaveBeenCalled();
  });
});
