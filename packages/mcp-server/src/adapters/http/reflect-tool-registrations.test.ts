// plan-memory-reflect.md Phase 3: knowhow_reflect over a real McpServer + SDK Client (InMemoryTransport); only the ReflectPort is
// faked (rule-testing rule 4). Covers registration, strict input, the wire, TOON/JSON parity, the viewer reaching the port and logs.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { decode } from "@toon-format/toon";
import { describe, expect, it, vi } from "vitest";

import type { McpServerDeps, ReflectPort } from "../../app/ports.js";
import type { ResolvedIdentityForQuery } from "../../domain/query-context.js";
import { toonEncoder } from "../toon-encoding.js";
import { REFLECT_TOOL_DESCRIPTION, registerTools } from "./tool-registrations.js";

const GROUP = "aaaaaaaa-0000-0000-0000-000000000001";
const MEMBER: ResolvedIdentityForQuery = { tenantId: "t1", accessLevel: "public", memberId: "m1", displayName: "Ann", groupIds: [GROUP] };
const ORG_KEY: ResolvedIdentityForQuery = { tenantId: "t1", accessLevel: "internal" };

const ANSWERED = {
  status: "answered" as const,
  answer: "Retries use jitter.",
  containsRestricted: true,
  citations: [{ citationKey: "chunk:c1", ref: { type: "chunk" as const, id: "c1" }, title: "Billing retries", quote: "Retries cap at 5.", trustTier: 2 as const, epistemicStatus: "stated" as const, unverified: true as const, origin: "agent_note" }],
};

function port(outcome: Awaited<ReturnType<ReflectPort["execute"]>> = ANSWERED) {
  return { execute: vi.fn(async () => outcome) };
}

function deps(reflect: ReflectPort | undefined, over: Partial<McpServerDeps> = {}): McpServerDeps {
  return {
    search: { execute: async () => { throw new Error("unused"); } },
    getRef: { execute: async () => { throw new Error("unused"); } },
    getRelated: { execute: async () => ({ kind: "NotFound" as const }) },
    identityResolver: { resolve: async () => ({ ok: false, reason: "unauthenticated" }) },
    compactFactContextEnabled: false,
    toonEncodingEnabled: true,
    toonEncoder,
    ...(reflect !== undefined ? { reflect } : {}),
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
const call = async (d: McpServerDeps, args: Record<string, unknown>, identity = MEMBER) => {
  const { client, close } = await connect(d, identity);
  try {
    return (await client.callTool({ name: "knowhow_reflect", arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  } finally {
    await close();
  }
};

describe("knowhow_reflect registration", () => {
  it("is listed only when a ReflectPort is wired, read-only, with the spend, refusal and restricted-answer wording", async () => {
    const off = await connect(deps(undefined));
    expect((await off.client.listTools()).tools.map((t) => t.name)).not.toContain("knowhow_reflect");
    await off.close();
    const on = await connect(deps(port()));
    const tool = (await on.client.listTools()).tools.find((t) => t.name === "knowhow_reflect")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    for (const needle of ["spends tokens", "reflect_disabled", "rate_limited", "budget_exhausted", "contains_restricted", "unverified", "knowhow_my_memories", "response_format", '{"query"']) {
      expect(REFLECT_TOOL_DESCRIPTION).toContain(needle);
    }
    expect(REFLECT_TOOL_DESCRIPTION).not.toContain("passed to knowhow_fetch"); // a member key cannot fetch memories
    expect(tool.description).toBe(REFLECT_TOOL_DESCRIPTION);
    await on.close();
  });

  it("the input schema is strict: no viewer, owner, tenant, limit or model argument", async () => {
    const { client, close } = await connect(deps(port()));
    const tool = (await client.listTools()).tools.find((t) => t.name === "knowhow_reflect")!;
    expect(Object.keys((tool.inputSchema as { properties: object }).properties).sort()).toEqual(["query", "response_format", "scope"]);
    expect((tool.inputSchema as { additionalProperties?: boolean }).additionalProperties).toBe(false);
    await close();
    for (const bad of [{ query: "q", viewer: "user:x" }, { query: "q", owner: "x" }, { query: "q", tenant_id: "t2" }, { query: "q", limit: 5 }, { query: "q", model: "x" }, { query: "q", scope: "everything" }, { query: "" }, { query: "x".repeat(1001) }]) {
      const p = port();
      const r = await call(deps(p), bad).catch((e: unknown) => ({ isError: true, content: [{ text: String(e) }] }));
      expect(r.isError, JSON.stringify(bad)).toBe(true);
      expect(p.execute).not.toHaveBeenCalled();
    }
  });
});

describe("knowhow_reflect handler", () => {
  it("passes the member id and a viewer-scoped context (viewer and groups from the identity only), default scope memory", async () => {
    const p = port();
    await call(deps(p), { query: "  how do retries work?  " });
    const [query, scope, memberId, ctx] = p.execute.mock.calls[0] as unknown as [string, string, string, { tenantId: string; viewer: string; viewerGroups: string[] }];
    expect([query, scope, memberId]).toEqual(["how do retries work?", "memory", "m1"]);
    expect(ctx).toMatchObject({ tenantId: "t1", viewer: "user:m1", viewerGroups: [GROUP] });
  });

  it("never widens the level itself (search/app widens only its memory-source retrieval) and never passes the restriction from the wire", async () => {
    for (const scope of [undefined, "memory", "all"]) {
      for (const level of ["public", "internal", "restricted"] as const) {
        const p = port();
        await call(deps(p), { query: "q", ...(scope !== undefined && { scope }) }, { ...MEMBER, accessLevel: level });
        const args = p.execute.mock.calls[0] as unknown as [string, string, string, { accessLevel: string }, unknown];
        expect(args[3].accessLevel).toBe(level);
        expect(args[4]).toBeUndefined(); // no SearchOpts at all: memorySourcesOnly cannot arrive from the handler
      }
    }
    // a wire attempt to supply it is rejected by the strict schema
    const p = port();
    expect((await call(deps(p), { query: "q", memorySourcesOnly: true }).catch(() => ({ isError: true }))).isError).toBe(true);
    expect(p.execute).not.toHaveBeenCalled();
  });

  it("maps an answer: citations with prefixed refs, unverified, contains_restricted, suggested_next", async () => {
    const r = await call(deps(port()), { query: "q", scope: "all" });
    const body = JSON.parse(textOf(r));
    expect(body).toMatchObject({
      status: "answered", answer: "Retries use jitter.", contains_restricted: true, unverified: true,
      citations: [{ key: "chunk:c1", ref: "chunk:c1", title: "Billing retries", quote: "Retries cap at 5.", trust_tier: 2, epistemic_status: "stated", unverified: true, origin: "agent_note" }],
    });
    expect(body.suggested_next.map((n: { action: string }) => n.action)).toEqual(["knowhow_my_memories"]); // never knowhow_fetch: a member key cannot fetch memories
    expect(body).not.toHaveProperty("has_more");
  });

  it("fails closed to contains_restricted true when the outcome does not say", async () => {
    const r = await call(deps(port({ ...ANSWERED, containsRestricted: undefined })), { query: "q" });
    expect(JSON.parse(textOf(r)).contains_restricted).toBe(true);
  });

  it.each([["reflect_disabled"], ["rate_limited"], ["budget_exhausted"]] as const)("a %s denial is an abstained result with that reason and a knowhow_my_memories hint", async (reason) => {
    const r = await call(deps(port({ status: "denied", reason })), { query: "q" });
    expect(r.isError).not.toBe(true);
    expect(JSON.parse(textOf(r))).toMatchObject({ status: "abstained", reason, citations: [], contains_restricted: false, suggested_next: [{ action: "knowhow_my_memories" }] });
  });

  it("maps the model/search abstains and no_results", async () => {
    expect(JSON.parse(textOf(await call(deps(port({ status: "abstained", reason: "insufficient_sources" })), { query: "q" })))).toMatchObject({ status: "abstained", reason: "insufficient_sources" });
    expect(JSON.parse(textOf(await call(deps(port({ status: "no_results" })), { query: "q" })))).toMatchObject({ status: "no_results", citations: [] });
  });

  it("an organisation API key (no member) is denied, counted, and never reaches the port", async () => {
    const p = port();
    const onReflectDenied = vi.fn();
    const r = await call(deps(p, { onReflectDenied }), { query: "q" }, ORG_KEY);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("no_member");
    expect(onReflectDenied).toHaveBeenCalledOnce();
    expect(p.execute).not.toHaveBeenCalled();
  });

  it("logs ids, the query LENGTH and counts, never the query, the answer or any note text", async () => {
    const reflectLog = vi.fn();
    await call(deps(port(), { reflectLog }), { query: "super secret query words" });
    expect(reflectLog).toHaveBeenCalledOnce();
    const logged = JSON.stringify(reflectLog.mock.calls);
    expect(reflectLog.mock.calls[0]![1]).toMatchObject({ tenantId: "t1", memberId: "m1", queryLength: 24, status: "answered", citations: 1 });
    for (const text of ["super secret", "Retries use jitter", "Retries cap at 5", "Billing retries"]) expect(logged).not.toContain(text);
  });

  it("a throwing log or counter never changes the result", async () => {
    const r = await call(deps(port(), { reflectLog: () => { throw new Error("sink down"); } }), { query: "q" });
    expect(JSON.parse(textOf(r)).status).toBe("answered");
  });

  it("a port that throws is a generic unavailable error and a class-only log, never the thrown message", async () => {
    const p = { execute: vi.fn(async () => { throw new TypeError("db password=hunter2"); }) };
    const reflectLog = vi.fn();
    const r = await call(deps(p, { reflectLog }), { query: "q" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("unavailable");
    expect(textOf(r) + JSON.stringify(reflectLog.mock.calls)).not.toContain("hunter2");
    expect(reflectLog).toHaveBeenCalledWith("mcp.reflect_failed", expect.objectContaining({ errorClass: "TypeError" }), "warn");
  });

  it("a budget_exhausted denial logs at WARN, other denials and answers at info", async () => {
    const levelFor = async (outcome: Awaited<ReturnType<ReflectPort["execute"]>>) => {
      const reflectLog = vi.fn();
      await call(deps(port(outcome), { reflectLog }), { query: "q" });
      return reflectLog.mock.calls[0]![2];
    };
    expect(await levelFor({ status: "denied", reason: "budget_exhausted" })).toBe("warn");
    expect(await levelFor({ status: "denied", reason: "rate_limited" })).toBe("info");
    expect(await levelFor(ANSWERED)).toBe("info");
  });

  it("counts a bad query as invalid (no port call, no query text in the error counter path)", async () => {
    const onReflectInvalid = vi.fn();
    const p = port();
    // the schema rejects empty and over-long queries before the handler; a whitespace-only query reaches the handler's own check
    const r = await call(deps(p, { onReflectInvalid }), { query: "   " });
    expect(r.isError).toBe(true);
    expect(onReflectInvalid).toHaveBeenCalledOnce();
    expect(p.execute).not.toHaveBeenCalled();
  });
});

describe("knowhow_reflect response_format", () => {
  it("toon decodes to exactly the JSON body", async () => {
    const d = deps(port());
    const json = JSON.parse(textOf(await call(d, { query: "q" })));
    const toon = decode(textOf(await call(d, { query: "q", response_format: "toon" })));
    expect(toon).toEqual(json);
  });
});
