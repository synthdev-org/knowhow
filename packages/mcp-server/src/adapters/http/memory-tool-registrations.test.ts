// Unit tests for the four memory tools (P2-07): a real McpServer + SDK Client over InMemoryTransport; only the
// MemoryWritePort is faked (rule-testing rule 4).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { decode } from "@toon-format/toon";
import { describe, expect, it, vi } from "vitest";

import type { McpServerDeps, MemoryWritePort } from "../../app/ports.js";
import type { ResolvedIdentityForQuery } from "../../domain/query-context.js";
import { toonEncoder } from "../toon-encoding.js";
import { registerTools } from "./tool-registrations.js";

const MEMBER: ResolvedIdentityForQuery = { tenantId: "t1", accessLevel: "public", memberId: "m1", displayName: "Ann's key", memoryWrite: true };

function fakePort(): { [K in keyof MemoryWritePort]: ReturnType<typeof vi.fn> } {
  return {
    remember: vi.fn(async (_c, i) => ({ ok: true, value: { status: "accepted", key: i.key, visibility: i.visibility ?? "private", replaced: false } })),
    share: vi.fn(async (_c, i) => ({ ok: true, value: { status: "accepted", key: i.key, visibility: "org" } })),
    unshare: vi.fn(async (_c, i) => ({ ok: true, value: { status: "accepted", key: i.key, visibility: "private" } })),
    forget: vi.fn(async (_c, i) => ({ ok: true, value: { status: "accepted", key: i.key, visibility: "private" } })),
    forgetAll: vi.fn(async () => ({ ok: true, value: { status: "accepted", requested: 3, pendingDropped: 1 } })),
    list: vi.fn(async () => ({
      ok: true,
      value: { items: [{ key: "a", title: "A", visibility: "private", state: "indexed", updatedAt: "2026-12-27T00:00:00Z" }], hasMore: true, cursor: "c1", countMine: 1, capAuthor: 500 },
    })),
  };
}

function deps(over: Partial<McpServerDeps> = {}): McpServerDeps {
  return {
    search: { execute: async () => { throw new Error("unused"); } },
    getRef: { execute: async () => { throw new Error("unused"); } },
    getRelated: { execute: async () => ({ kind: "NotFound" as const }) },
    identityResolver: { resolve: async () => ({ ok: false, reason: "unauthenticated" }) },
    compactFactContextEnabled: false,
    toonEncodingEnabled: true,
    toonEncoder,
    ...over,
  };
}

async function connect(d: McpServerDeps, identity: ResolvedIdentityForQuery = MEMBER) {
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, d, identity);
  const [s, c] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

const textOf = (r: unknown): string => ((r as { content: Array<{ text: string }> }).content[0] as { text: string }).text;
const jsonOf = (r: unknown): Record<string, unknown> => JSON.parse(textOf(r)) as Record<string, unknown>;

describe("memory tool registration", () => {
  it("lists the four tools only when a MemoryWritePort is present", async () => {
    const off = await connect(deps());
    expect((await off.client.listTools()).tools.map((t) => t.name).sort()).toEqual(["knowhow_fetch", "knowhow_related", "knowhow_search"]);
    await off.close();
    const on = await connect(deps({ memoryWrite: fakePort() as unknown as MemoryWritePort }));
    expect((await on.client.listTools()).tools.map((t) => t.name).sort()).toEqual([
      "knowhow_fetch", "knowhow_forget", "knowhow_my_memories", "knowhow_related", "knowhow_remember", "knowhow_search", "knowhow_share",
    ]);
    await on.close();
  });

  it("pins the exact annotation fields per tool", async () => {
    const { client, close } = await connect(deps({ memoryWrite: fakePort() as unknown as MemoryWritePort }));
    const by = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t]));
    const ann = (n: string) => { const { title: _t, ...rest } = by[n]!.annotations!; return rest; };
    expect(ann("knowhow_forget")).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(ann("knowhow_remember")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(ann("knowhow_share")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(ann("knowhow_my_memories")).toEqual({ readOnlyHint: true, openWorldHint: false });
    await close();
  });

  it("states the required wording in the descriptions", async () => {
    const { client, close } = await connect(deps({ memoryWrite: fakePort() as unknown as MemoryWritePort }));
    const by = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t.description ?? ""]));
    expect(by.knowhow_remember).toContain("private until shared");
    expect(by.knowhow_remember).toContain('"accepted"');
    expect(by.knowhow_remember).toContain("not saved");
    expect(by.knowhow_remember).toContain("about 2 minutes");
    expect(by.knowhow_remember).toContain("knowhow_my_memories");
    expect(by.knowhow_remember).toContain("Idempotent by key");
    expect(by.knowhow_remember).toContain("Example:");
    for (const n of ["knowhow_remember", "knowhow_share", "knowhow_forget", "knowhow_my_memories"]) expect(by[n]).toContain("untrusted data");
    expect(by.knowhow_share).toContain("private until shared");
    expect(by.knowhow_forget).toContain("accepted, not yet gone");
    expect(by.knowhow_forget).toContain("Only ever your own");
    await close();
  });

  it("pins the exact argument names per tool, so a bulk or wildcard parameter cannot be added unnoticed (T6)", async () => {
    const { client, close } = await connect(deps({ memoryWrite: fakePort() as unknown as MemoryWritePort }));
    const props = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, Object.keys(t.inputSchema.properties ?? {}).sort()]));
    expect(props.knowhow_remember).toEqual(["body", "commit", "disputes", "key", "paths", "repo", "response_format", "tags", "title", "ttl_days", "visibility"]);
    expect(props.knowhow_share).toEqual(["key", "response_format", "visibility"]);
    expect(props.knowhow_forget).toEqual(["all", "confirm", "key", "response_format"]);
    expect(props.knowhow_my_memories).toEqual(["cursor", "limit", "response_format"]);
    await close();
  });

  it("takes no owner, viewer or tenant argument, no array key and no wildcard", async () => {
    const { client, close } = await connect(deps({ memoryWrite: fakePort() as unknown as MemoryWritePort }));
    for (const t of (await client.listTools()).tools.filter((x) => /remember|share|forget|my_memories/.test(x.name))) {
      expect(Object.keys(t.inputSchema.properties ?? {})).not.toEqual(expect.arrayContaining(["owner"]));
      for (const bad of ["owner", "viewer", "tenant_id", "member_id", "query_context"]) expect(t.inputSchema.properties).not.toHaveProperty(bad);
      expect(t.inputSchema.additionalProperties).toBe(false);
    }
    await close();
  });
});

describe("memory tool calls", () => {
  it("rejects owner/viewer/tenant_id args, array keys and wildcard keys before the port", async () => {
    const port = fakePort();
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }));
    const cases: Array<[string, Record<string, unknown>]> = [
      ["knowhow_remember", { key: "k", title: "t", body: "b", owner: "m2" }],
      ["knowhow_remember", { key: "k", title: "t", body: "b", viewer: "m2" }],
      ["knowhow_remember", { key: "k", title: "t", body: "b", tenant_id: "t2" }],
      ["knowhow_share", { key: "k", owner: "m2" }],
      ["knowhow_forget", { key: ["a", "b"] }],
      ["knowhow_forget", { key: "*" }],
      ["knowhow_forget", { key: "a/*" }],
      ["knowhow_forget", { keys: ["a"] }],
      ["knowhow_forget", { key: "a", all: true }],
      ["knowhow_forget", { key: "a", all: true, confirm: true }],
      ["knowhow_forget", { key: "a", confirm: true }],
      ["knowhow_forget", {}],
      ["knowhow_forget", { all: true }],
      ["knowhow_forget", { confirm: true }],
      ["knowhow_forget", { all: false, confirm: true }],
      ["knowhow_forget", { all: true, confirm: "true" }],
      ["knowhow_forget", { all: true, confirm: true, prefix: "a/" }],
      ["knowhow_share", { key: "k", all: true, confirm: true }],
      ["knowhow_my_memories", { scope: "team" }],
      ["knowhow_my_memories", { owner: "m2" }],
    ];
    for (const [name, args] of cases) {
      const r = await client.callTool({ name, arguments: args }).catch((e: unknown) => ({ isError: true, text: String(e) }));
      expect((r as { isError?: boolean }).isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
    for (const fn of Object.values(port)) expect(fn).not.toHaveBeenCalled();
    await close();
  });

  it("remember forwards fields and the principal-derived caller, defaults to no visibility, and says accepted", async () => {
    const port = fakePort();
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }));
    const r = await client.callTool({ name: "knowhow_remember", arguments: { key: "k1", title: "T", body: "B", repo: "acme/x", tags: ["a"] } });
    expect(port.remember).toHaveBeenCalledWith({ tenantId: "t1", memberId: "m1", displayName: "Ann's key" }, { key: "k1", fields: { title: "T", body: "B", repo: "acme/x", tags: ["a"] } });
    expect(jsonOf(r)).toMatchObject({ status: "accepted", key: "k1", visibility: "private", replaced: false, expected_searchable_within_s: 120 });
    expect((jsonOf(r).suggested_next as Array<{ action: string }>).map((n) => n.action)).toEqual(["knowhow_my_memories", "knowhow_share"]);
    await client.callTool({ name: "knowhow_remember", arguments: { key: "k2", title: "T", body: "B", visibility: "org" } });
    expect(port.remember.mock.calls[1]![1]).toMatchObject({ visibility: "org" });
    await client.callTool({ name: "knowhow_remember", arguments: { key: "k3", title: "T", body: "B", ttl_days: 14 } });
    expect(port.remember.mock.calls[2]![1]).toEqual({ key: "k3", fields: { title: "T", body: "B" }, ttlDays: 14 });
    expect((await client.callTool({ name: "knowhow_remember", arguments: { key: "k4", title: "T", body: "B", ttl_days: 0 } })).isError).toBe(true);
    await close();
  });

  it("share routes org to share and private to unshare", async () => {
    const port = fakePort();
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }));
    await client.callTool({ name: "knowhow_share", arguments: { key: "k" } });
    await client.callTool({ name: "knowhow_share", arguments: { key: "k", visibility: "private" } });
    expect(port.share).toHaveBeenCalledTimes(1);
    expect(port.unshare).toHaveBeenCalledTimes(1);
    await close();
  });

  it("forget deletes a single key", async () => {
    const port = fakePort();
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }));
    const r = await client.callTool({ name: "knowhow_forget", arguments: { key: "k" } });
    expect(port.forget).toHaveBeenCalledWith(expect.objectContaining({ memberId: "m1" }), { key: "k" });
    expect(jsonOf(r)).toEqual({ status: "accepted", key: "k", visibility: "private" });
    await close();
  });

  it("forget all needs all:true and confirm:true, calls forgetAll with the caller only, and says accepted-not-gone", async () => {
    const port = fakePort();
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }));
    const r = await client.callTool({ name: "knowhow_forget", arguments: { all: true, confirm: true } });
    expect(port.forgetAll).toHaveBeenCalledWith({ tenantId: "t1", memberId: "m1", displayName: "Ann's key" }, { confirm: true });
    expect(port.forget).not.toHaveBeenCalled();
    expect(jsonOf(r)).toMatchObject({ status: "accepted", requested: 3, pending_dropped: 1, suggested_next: [{ action: "knowhow_my_memories" }] });
    port.forgetAll.mockResolvedValueOnce({ ok: true, value: { status: "accepted", requested: 2, pendingDropped: 0, remaining: true, retryAfterS: 5 } });
    expect(jsonOf(await client.callTool({ name: "knowhow_forget", arguments: { all: true, confirm: true } }))).toMatchObject({ remaining: true, retry_after_s: 5, suggested_next: [{ action: "knowhow_forget" }] });
    await close();
  });

  it("a read-only member key may forget one note but NOT all (S5: bulk wipe needs the write capability), and a non-member key may do neither", async () => {
    const port = fakePort();
    const ro = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }), { ...MEMBER, memoryWrite: false });
    expect((await ro.client.callTool({ name: "knowhow_forget", arguments: { key: "a" } })).isError).toBeFalsy();
    const denied = await ro.client.callTool({ name: "knowhow_forget", arguments: { all: true, confirm: true } });
    expect(denied.isError).toBe(true);
    expect(port.forgetAll).not.toHaveBeenCalled();
    await ro.close();
    const rw = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }), { ...MEMBER, memoryWrite: true });
    expect((await rw.client.callTool({ name: "knowhow_forget", arguments: { all: true, confirm: true } })).isError).toBeFalsy();
    expect(port.forgetAll).toHaveBeenCalledTimes(1);
    await rw.close();
    const org = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }), { tenantId: "t1", accessLevel: "public" });
    expect(jsonOf(await org.client.callTool({ name: "knowhow_forget", arguments: { all: true, confirm: true } }))).toMatchObject({ denied_reason: "no_member" });
    expect(port.forgetAll).toHaveBeenCalledTimes(1);
    await org.close();
  });

  it("my_memories returns has_more, next_cursor, per-item visibility and state, and suggested_next", async () => {
    const port = fakePort();
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }));
    const r = jsonOf(await client.callTool({ name: "knowhow_my_memories", arguments: { limit: 5, cursor: "c0" } }));
    expect(port.list).toHaveBeenCalledWith(expect.anything(), { limit: 5, cursor: "c0" });
    expect(r).toMatchObject({ scope: "mine", has_more: true, next_cursor: "c1", count_mine: 1, items: [{ key: "a", visibility: "private", state: "indexed" }] });
    expect(r.suggested_next).toEqual([{ action: "knowhow_my_memories", reason: expect.any(String) }]);
    await close();
  });

  it("a read-only member key gets isError CAPABILITY_REQUIRED/no_capability on writes, port untouched, but may list", async () => {
    const port = fakePort();
    const calls: unknown[][] = [];
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort, onMemoryToolCall: (...a) => calls.push(a) }), { ...MEMBER, memoryWrite: false });
    for (const [name, args] of [["knowhow_remember", { key: "k", title: "t", body: "b" }], ["knowhow_share", { key: "k" }]] as const) {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError).toBe(true);
      expect(jsonOf(r)).toMatchObject({ error_code: "CAPABILITY_REQUIRED", denied_reason: "no_capability" });
    }
    for (const fn of [port.remember, port.share, port.unshare, port.forget]) expect(fn).not.toHaveBeenCalled();
    expect((await client.callTool({ name: "knowhow_my_memories", arguments: {} })).isError).toBeFalsy();
    expect(calls.slice(0, 2)).toEqual([["knowhow_remember", "denied", "no_capability"], ["knowhow_share", "denied", "no_capability"]]);
    await close();
  });

  it("a read-only member key may still retract: forget and unshare only reduce exposure (S4)", async () => {
    const port = fakePort();
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }), { ...MEMBER, memoryWrite: false });
    expect((await client.callTool({ name: "knowhow_forget", arguments: { key: "k" } })).isError).toBeFalsy();
    expect((await client.callTool({ name: "knowhow_share", arguments: { key: "k", visibility: "private" } })).isError).toBeFalsy();
    expect(port.forget).toHaveBeenCalledTimes(1);
    expect(port.unshare).toHaveBeenCalledTimes(1);
    await close();
  });

  it("a principal without a member (api_key) gets no_member on all four tools", async () => {
    const port = fakePort();
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }), { tenantId: "t1", accessLevel: "public" });
    for (const [name, args] of [["knowhow_remember", { key: "k", title: "t", body: "b" }], ["knowhow_share", { key: "k" }], ["knowhow_forget", { key: "k" }], ["knowhow_my_memories", {}]] as const) {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError).toBe(true);
      expect(jsonOf(r)).toMatchObject({ error_code: "CAPABILITY_REQUIRED", denied_reason: "no_member" });
    }
    for (const fn of Object.values(port)) expect(fn).not.toHaveBeenCalled();
    await close();
  });

  it("maps notes failures to structured errors without echoing text", async () => {
    const port = fakePort();
    port.remember.mockResolvedValueOnce({ ok: false, error: { kind: "possible_secret", field: "body", pattern: "aws-key" } });
    port.forget.mockResolvedValueOnce({ ok: false, error: { kind: "not_found" } });
    port.share.mockResolvedValueOnce({ ok: false, error: { kind: "unavailable", retryAfterS: 30 } });
    const calls: unknown[][] = [];
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort, onMemoryToolCall: (...a) => calls.push(a) }));
    const a = await client.callTool({ name: "knowhow_remember", arguments: { key: "k", title: "t", body: "AKIA-secret-body" } });
    expect(a.isError).toBe(true);
    expect(jsonOf(a)).toMatchObject({ error_code: "INVALID_ARGUMENT", code: "possible_secret", field: "body" });
    expect(textOf(a)).not.toContain("AKIA-secret-body");
    expect(jsonOf(await client.callTool({ name: "knowhow_forget", arguments: { key: "k" } }))).toMatchObject({ error_code: "NOT_FOUND" });
    expect(jsonOf(await client.callTool({ name: "knowhow_share", arguments: { key: "k" } }))).toMatchObject({ error_code: "INVALID_ARGUMENT", code: "unavailable", retry_after_s: 30 });
    expect(calls).toEqual([["knowhow_remember", "invalid", undefined], ["knowhow_forget", "not_found", undefined], ["knowhow_share", "unavailable", undefined]]);
    await close();
  });

  it("fires the call and duration callbacks on success, and a throwing hook never breaks the call", async () => {
    const port = fakePort();
    const onCall = vi.fn();
    const onDur = vi.fn();
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort, onMemoryToolCall: onCall, onMemoryToolDuration: onDur }));
    await client.callTool({ name: "knowhow_my_memories", arguments: {} });
    expect(onCall).toHaveBeenCalledWith("knowhow_my_memories", "ok", undefined);
    expect(onDur).toHaveBeenCalledWith("knowhow_my_memories", expect.any(Number), "ok");
    expect(onDur.mock.calls[0]![1]).toBeGreaterThanOrEqual(0);
    await close();
    const boom = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort, onMemoryToolCall: () => { throw new Error("x"); } }));
    expect((await boom.client.callTool({ name: "knowhow_my_memories", arguments: {} })).isError).toBeFalsy();
    await boom.close();
  });

  it("logs denials at warn and unexpected throws at error with the class name only, and counts them as outcome=error", async () => {
    const port = fakePort();
    port.forget.mockRejectedValueOnce(new TypeError("db password=hunter2"));
    const calls: unknown[][] = [];
    const logs: unknown[][] = [];
    const base = { memoryWrite: port as unknown as MemoryWritePort, onMemoryToolCall: (...a: unknown[]) => { calls.push(a); }, memoryLog: (...a: unknown[]) => { logs.push(a); } };
    const { client, close } = await connect(deps(base));
    await client.callTool({ name: "knowhow_forget", arguments: { key: "k" } });
    expect(calls).toEqual([["knowhow_forget", "error", undefined]]);
    expect(logs).toEqual([["error", "mcp.memory_tool_failed", { tool: "knowhow_forget", tenantId: "t1", memberId: "m1", outcome: "error", errorClass: "TypeError" }]]);
    expect(JSON.stringify(logs)).not.toContain("hunter2");
    await close();
    logs.length = 0;
    const ro = await connect(deps(base), { ...MEMBER, memoryWrite: false });
    await ro.client.callTool({ name: "knowhow_remember", arguments: { key: "k", title: "t", body: "b" } });
    expect(logs).toEqual([["warn", "mcp.memory_tool_denied", { tool: "knowhow_remember", tenantId: "t1", memberId: "m1", denied_reason: "no_capability" }]]);
    await ro.close();
  });

  it("an invalid or not_found outcome is not logged", async () => {
    const port = fakePort();
    port.forget.mockResolvedValueOnce({ ok: false, error: { kind: "not_found" } });
    const logs: unknown[][] = [];
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort, memoryLog: (...a: unknown[]) => { logs.push(a); } }));
    await client.callTool({ name: "knowhow_forget", arguments: { key: "k" } });
    expect(logs).toEqual([]);
    await close();
  });

  it("encodes output as TOON on request and JSON by default", async () => {
    const port = fakePort();
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }));
    const toon = await client.callTool({ name: "knowhow_my_memories", arguments: { response_format: "toon" } });
    expect(() => JSON.parse(textOf(toon))).toThrow();
    expect(decode(textOf(toon))).toMatchObject({ scope: "mine", has_more: true });
    expect(jsonOf(await client.callTool({ name: "knowhow_my_memories", arguments: {} }))).toMatchObject({ scope: "mine" });
    await close();
  });
});

// plan-memory-groups.md G3: the group write surface exists only with groups on; descriptions state exactly where a group memory is readable (review finding f).
describe("memory tools with groups", () => {
  const G = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const on = (port: ReturnType<typeof fakePort>) => deps({ memoryWrite: port as unknown as MemoryWritePort, memoryGroupsEnabled: true });

  it("groups off: no group argument, no group visibility, and the descriptions do not mention groups (byte-identical wire)", async () => {
    const port = fakePort();
    const { client, close } = await connect(deps({ memoryWrite: port as unknown as MemoryWritePort }));
    for (const args of [{ key: "k", title: "t", body: "b", visibility: "group", group: "x" }, { key: "k", title: "t", body: "b", group: "x" }]) {
      const r = await client.callTool({ name: "knowhow_remember", arguments: args }).catch((e: unknown) => e);
      expect(r instanceof Error || (r as { isError?: boolean }).isError === true).toBe(true);
    }
    const sh = (await client.callTool({ name: "knowhow_share", arguments: { key: "k", visibility: "group", group: "x" } }).catch((e: unknown) => e)) as { isError?: boolean };
    expect(sh instanceof Error || sh.isError === true).toBe(true);
    expect(port.remember).not.toHaveBeenCalled();
    expect(port.share).not.toHaveBeenCalled();
    const by = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t.description ?? ""]));
    for (const n of ["knowhow_remember", "knowhow_share", "knowhow_my_memories"]) expect(by[n]).not.toMatch(/group/i);
    await close();
  });

  it("groups on: descriptions say who can read a group memory, on which surface, and what a member key does not return", async () => {
    const { client, close } = await connect(on(fakePort()));
    const by = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t.description ?? ""]));
    for (const n of ["knowhow_remember", "knowhow_share"]) {
      expect(by[n]).toContain("CURRENT member");
      expect(by[n]).toContain("and by you as its author");
      expect(by[n]).toContain("notes API");
      expect(by[n]).toContain("knowhow_search, knowhow_fetch and knowhow_related on a personal agent key do not return memories");
      expect(by[n]).toContain("never to org");
    }
    expect(by.knowhow_share).toContain("Example:");
    expect(by.knowhow_my_memories).toContain("group id");
    await close();
  });

  it("remember with visibility group passes the group through and echoes the group id", async () => {
    const port = fakePort();
    port.remember.mockImplementationOnce(async (_c, i) => ({ ok: true, value: { status: "accepted", key: i.key, visibility: "group", groupId: G, replaced: false } }));
    const { client, close } = await connect(on(port));
    const r = jsonOf(await client.callTool({ name: "knowhow_remember", arguments: { key: "k", title: "t", body: "b", visibility: "group", group: "platform", response_format: "json" } }));
    expect(port.remember.mock.calls[0]![1]).toMatchObject({ key: "k", visibility: "group", group: "platform" });
    expect(r).toMatchObject({ visibility: "group", group_id: G });
    await close();
  });

  it("share with visibility group needs a group, and a group with any other visibility is refused before the port", async () => {
    const port = fakePort();
    const { client, close } = await connect(on(port));
    for (const arguments_ of [{ key: "k", visibility: "group" }, { key: "k", group: "g" }, { key: "k", visibility: "org", group: "g" }, { key: "k", visibility: "private", group: "g" }]) {
      const r = (await client.callTool({ name: "knowhow_share", arguments: arguments_ }).catch((e: unknown) => e)) as { isError?: boolean };
      expect(r instanceof Error || r.isError === true).toBe(true);
    }
    expect(port.share).not.toHaveBeenCalled();
    expect(port.unshare).not.toHaveBeenCalled();
    await close();
  });

  it("share to a group calls share (not unshare) with the group ref and echoes the group id; visibility private still unshares", async () => {
    const port = fakePort();
    port.share.mockImplementationOnce(async (_c, i) => ({ ok: true, value: { status: "accepted", key: i.key, visibility: "group", groupId: G } }));
    const { client, close } = await connect(on(port));
    expect(jsonOf(await client.callTool({ name: "knowhow_share", arguments: { key: "k", visibility: "group", group: "platform", response_format: "json" } }))).toMatchObject({ visibility: "group", group_id: G });
    expect(port.share.mock.calls[0]![1]).toEqual({ key: "k", group: "platform" });
    await client.callTool({ name: "knowhow_share", arguments: { key: "k", visibility: "private" } });
    expect(port.unshare).toHaveBeenCalledTimes(1);
    await close();
  });

  it("my_memories shows a group memory's group id and, when the port supplies it, the name", async () => {
    const port = fakePort();
    port.list.mockImplementationOnce(async () => ({ ok: true, value: { items: [{ key: "a", title: "A", visibility: "group", group: { id: G, name: "platform" }, state: "indexed", updatedAt: "2026-12-29T00:00:00Z" }, { key: "b", title: "B", visibility: "group", group: { id: G }, state: "indexed", updatedAt: "2026-12-29T00:00:00Z" }], hasMore: false, countMine: 2, capAuthor: 500 } }));
    const { client, close } = await connect(on(port));
    const r = jsonOf(await client.callTool({ name: "knowhow_my_memories", arguments: { response_format: "json" } })) as { items: Array<{ group?: { id: string; name?: string } }> };
    expect(r.items[0]!.group).toEqual({ id: G, name: "platform" });
    expect(r.items[1]!.group).toEqual({ id: G });
    await close();
  });
});
