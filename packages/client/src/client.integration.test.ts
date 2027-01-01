// A faithful in-process stand-in for mcp-server's /mcp edge (stateless Streamable HTTP, a fresh
// server per POST, 404 for anything else, SSE replies) plus the notes REST listener. The client
// talks to it over a real socket with the real MCP SDK.
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema, ListResourcesRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createClient, KnowhowAuthError, KnowhowConfigError, KnowhowNotesError, KnowhowRateLimitError, KnowhowScopeError, KnowhowServerError, KnowhowToolError, KnowhowTransportError, type KnowhowClient } from "./index.js";

const KEY = "test-api-key";
const NOTES_KEY = "test-notes-key";
const DOC = "123e4567-e89b-12d3-a456-426614174000";
const sent: { tool: string; args: unknown }[] = [];

let sourcesWire: Record<string, unknown> | null = null;

function result(r: { structured?: unknown; error?: unknown }) {
  if (r.error) return { isError: true, content: [{ type: "text", text: JSON.stringify(r.error) }] };
  return { structuredContent: r.structured as Record<string, unknown>, content: [{ type: "text", text: JSON.stringify(r.structured) }] };
}

function item(n: number) {
  return { ref: `doc:${DOC}`, content: `hit ${n}`, score: 1 / n, fact_context: null, conflict_flag: null, content_truncated: false, content_full_length: 5, suggested_next: [] };
}

function buildMcp(): Server {
  const s = new Server({ name: "fake", version: "0" }, { capabilities: { tools: {}, resources: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  s.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
  s.setRequestHandler(ReadResourceRequestSchema, async (req) => ({
    contents: [{ uri: req.params.uri, mimeType: "application/json", text: JSON.stringify({ status: "ok", projects: [{ name: "p", enabled: true, scopes: ["project:p"] }], truncated: false }) }],
  }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    sent.push({ tool: req.params.name, args });
    switch (req.params.name) {
      case "knowhow_search": {
        if (args.query === "boom") throw new Error("SearchUnavailable");
        if (args.query === "slow") await new Promise((r) => setTimeout(r, 2000));
        const page = args.cursor === "c2" ? 2 : args.cursor === "c3" ? 3 : 1;
        const next = page === 1 ? "c2" : page === 2 ? "c3" : null;
        return result({ structured: { results: [item(page)], next_cursor: next, has_more: next !== null } });
      }
      case "knowhow_fetch":
        if (String(args.ref).startsWith("chunk:")) return result({ error: { error_code: "NOT_FOUND", message: "no such ref" } });
        return result({ structured: { ref: args.ref, title: "T", source: "s", source_url: null, content: "full", updated_at: "now", conflict_flag: null } });
      case "knowhow_related":
        return result({ structured: { entity: { ref: `entity:${DOC}`, name: String(args.entity_ref), type: "service" }, related: [] } });
      case "knowhow_sources":
        return result({ structured: sourcesWire ?? { projects_enabled: false, projects: [{ project: null, enabled: true, sources: [] }], totals: { sources: 0, documents: 0 }, truncated: false } });
      default:
        return result({ error: { error_code: "INVALID_ARGUMENT", message: "unknown tool" } });
    }
  });
  return s;
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(payload));
}

let http: HttpServer;
let origin: string;

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = req.url ?? "";
  if (url.startsWith("/mcp")) {
    if (req.method !== "POST") return json(res, 404, { error: "not_found" });
    const auth = req.headers.authorization;
    if (auth === "Bearer rate-limited") return json(res, 429, { error: "slow down" }, { "retry-after": "9" });
    if (auth === "Bearer wrong-tenant") return json(res, 403, { error: "tenant_unusable" });
    if (auth === "Bearer broken") return json(res, 500, { error: "internal_error" });
    if (auth !== `Bearer ${KEY}`) return json(res, 401, { error: "unauthenticated" });
    const raw = await body(req);
    const server = buildMcp();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void transport.close().then(() => server.close()));
    await server.connect(transport);
    return transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  }
  if (url === "/html/mcp") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end("<html>login</html>");
  }
  if (url === "/redirect/mcp") {
    res.writeHead(302, { location: "http://evil.example/mcp" });
    return res.end();
  }
  if (url.startsWith("/notes/v1/notes")) {
    if (req.headers.authorization !== `Bearer ${NOTES_KEY}`) return json(res, 401, { error_code: "unauthenticated", message: "no", retryable: false, suggested_next: [] });
    const path = url.slice("/notes".length);
    if (req.method === "PUT") {
      const b = JSON.parse(await body(req)) as { body?: string };
      if (b.body?.includes("AKIA")) return json(res, 422, { error_code: "possible_secret", message: "secret", field: "body", retryable: false, suggested_next: [], pattern: "aws" });
      if (path === "/v1/notes/rl") return json(res, 429, { error_code: "rate_limited", message: "x", retryable: true, retry_after_s: 1, suggested_next: [] }, { "retry-after": "1" });
      return json(res, 202, { status: "accepted", key: decodeURIComponent(path.slice("/v1/notes/".length)), expected_searchable_within_s: 120, visibility_floor: "internal", next: [] });
    }
    if (req.method === "DELETE" && path === "/v1/notes?confirm=true") return json(res, 202, { status: "accepted", requested: 2, pending_dropped: 1, remaining: true, retry_after_s: 5 });
    if (req.method === "DELETE") return json(res, 202, { status: "accepted", key: decodeURIComponent(path.slice("/v1/notes/".length)) });
    if (path.startsWith("/v1/notes?")) return json(res, 200, { count_total: 1, count_mine: 1, cap_tenant: 10, cap_author: 5, items: [{ id: "1", key: "a/b", title: "t", author: "u", updated_at: "now" }], has_more: false, visibility_floor: "internal", echo: url });
    return json(res, 200, { key: decodeURIComponent(path.slice("/v1/notes/".length)), state: "indexed", title: "t" });
  }
  return json(res, 404, { error: "not_found" });
}

beforeAll(async () => {
  http = createServer((req, res) => void handle(req, res).catch(() => json(res, 500, { error: "internal_error" })));
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => http.close(() => r())));

const make = (over: Partial<{ apiKey: string; baseUrl: string; timeoutMs: number }> = {}): KnowhowClient =>
  createClient({ baseUrl: `${origin}/mcp`, apiKey: KEY, notesUrl: `${origin}/notes`, notesKey: NOTES_KEY, timeoutMs: 5000, ...over });

describe("MCP tools over a real in-process server", () => {
  it("searches and passes arguments through", async () => {
    const res = await make().search({ query: "q", query_context: { scopes: ["project:p"], scope_mode: "strict" }, limit: 3 });
    expect(res.results[0]?.content).toBe("hit 1");
    expect(sent.at(-1)).toEqual({ tool: "knowhow_search", args: { query: "q", query_context: { scopes: ["project:p"], scope_mode: "strict" }, limit: 3 } });
  });

  it("paginates across pages and flattens results", async () => {
    const all: string[] = [];
    for await (const r of make().searchAll({ query: "q" })) all.push(r.content);
    expect(all).toEqual(["hit 1", "hit 2", "hit 3"]);
  });

  it("stops paginating at maxPages", async () => {
    const pages = [];
    for await (const p of make().searchPages({ query: "q" }, { maxPages: 2 })) pages.push(p);
    expect(pages).toHaveLength(2);
  });

  it("fetches with a type matching the ref and related by name", async () => {
    const c = make();
    const doc = await c.fetch(`doc:${DOC}`);
    expect(doc.content).toBe("full");
    expect((await c.related("payments")).entity.name).toBe("payments");
  });

  it("reads the projects resource", async () => {
    const p = await make().projects();
    expect(p.status === "ok" && p.projects[0]?.name).toBe("p");
  });

  it("lists what is indexed with knowhow_sources and sends no arguments", async () => {
    sent.length = 0;
    const r = await make().sources();
    expect(r.totals).toEqual({ sources: 0, documents: 0 });
    expect(sent.at(-1)).toEqual({ tool: "knowhow_sources", args: {} });
  });

  it("rejects a sources response without a boolean projects_enabled or with non-object projects", async () => {
    const good = { projects_enabled: false, projects: [], totals: { sources: 0, documents: 0 }, truncated: false };
    try {
      for (const wire of [{ ...good, projects_enabled: undefined }, { ...good, projects_enabled: "no" }, { ...good, projects: [1] }]) {
        sourcesWire = wire;
        await expect(make().sources()).rejects.toThrow(/lacks projects_enabled/);
      }
    } finally {
      sourcesWire = null;
    }
  });

  it("surfaces tool errors as KnowhowToolError", async () => {
    await expect(make().fetch(`chunk:${DOC}`)).rejects.toMatchObject({ name: "KnowhowToolError", errorCode: "NOT_FOUND" });
  });

  it("maps a JSON-RPC failure to KnowhowServerError", async () => {
    await expect(make().search({ query: "boom" })).rejects.toBeInstanceOf(KnowhowServerError);
  });

  it("maps edge statuses to typed errors", async () => {
    await expect(make({ apiKey: "bad" }).search({ query: "q" })).rejects.toBeInstanceOf(KnowhowAuthError);
    await expect(make({ apiKey: "wrong-tenant" }).search({ query: "q" })).rejects.toBeInstanceOf(KnowhowScopeError);
    await expect(make({ apiKey: "rate-limited" }).search({ query: "q" })).rejects.toMatchObject({ retryAfterS: 9 });
    await expect(make({ apiKey: "broken" }).search({ query: "q" })).rejects.toBeInstanceOf(KnowhowServerError);
    await expect(make({ baseUrl: `${origin}/nope` }).search({ query: "q" })).rejects.toBeInstanceOf(KnowhowConfigError);
  });

  it("never leaks the credential in an error message", async () => {
    const err = await make({ apiKey: "bad-secret-value" }).search({ query: "q" }).catch((e: Error) => e);
    expect(String((err as Error).message) + JSON.stringify(err)).not.toContain("bad-secret-value");
  });

  it("refuses redirects", async () => {
    await expect(make({ baseUrl: `${origin}/redirect/mcp` }).search({ query: "q" })).rejects.toMatchObject({ name: "KnowhowTransportError", retryable: false });
  });

  it("reports a 200 text/html reply as a non-retryable response-shape error", async () => {
    await expect(make({ baseUrl: `${origin}/html/mcp` }).search({ query: "q" })).rejects.toMatchObject({ name: "KnowhowResponseShapeError", retryable: false });
  });

  it("times out", async () => {
    await expect(make({ timeoutMs: 150 }).search({ query: "slow" })).rejects.toMatchObject({ name: "KnowhowTransportError", retryable: true });
  });

  it("honours a caller AbortSignal", async () => {
    const ac = new AbortController();
    const p = make().search({ query: "slow" }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: "KnowhowTransportError", detail: "aborted by caller" });
  });

  it("reports a refused connection as retryable transport error", async () => {
    const err = await make({ baseUrl: "http://127.0.0.1:1/mcp" }).search({ query: "q" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KnowhowTransportError);
  });
});

describe("notes over REST", () => {
  it("remembers, gets, lists and forgets with the key as one path segment", async () => {
    const c = make();
    expect((await c.remember("payments/retry", { title: "t", body: "b" })).key).toBe("payments/retry");
    expect((await c.getNote("payments/retry")).state).toBe("indexed");
    expect((await c.listNotes({ scope: "team", limit: 5 })).items[0]?.key).toBe("a/b");
    expect((await c.forget("payments/retry")).status).toBe("accepted");
  });

  it("forgetAll sends DELETE /v1/notes?confirm=true and returns the typed ack", async () => {
    const r = await make().forgetAll();
    expect(r).toMatchObject({ status: "accepted", requested: 2, pending_dropped: 1, remaining: true, retry_after_s: 5 });
  });

  it("maps notes errors", async () => {
    const c = make();
    await expect(c.remember("k", { title: "t", body: "AKIA" })).rejects.toBeInstanceOf(KnowhowNotesError);
    await expect(c.remember("rl", { title: "t", body: "b" })).rejects.toBeInstanceOf(KnowhowRateLimitError);
    await expect(createClient({ baseUrl: `${origin}/mcp`, apiKey: KEY, notesUrl: `${origin}/notes`, notesKey: "x" }).getNote("k")).rejects.toBeInstanceOf(KnowhowAuthError);
  });

  it("does not send the MCP key to the notes listener", async () => {
    await expect(createClient({ baseUrl: `${origin}/mcp`, apiKey: KEY, notesUrl: `${origin}/notes`, notesKey: KEY }).getNote("k")).rejects.toBeInstanceOf(KnowhowAuthError);
  });

  it("requires notes config", async () => {
    await expect(createClient({ baseUrl: `${origin}/mcp`, apiKey: KEY }).listNotes()).rejects.toBeInstanceOf(KnowhowConfigError);
  });
});

describe("construction", () => {
  it("rejects plain http to a non-loopback host", () => {
    expect(() => createClient({ baseUrl: "http://kh.example/mcp", apiKey: "k" })).toThrow(KnowhowConfigError);
  });
  it("accepts a bearer token in place of an api key", async () => {
    // KEY is used as the token: the server treats both identically.
    expect((await createClient({ baseUrl: `${origin}/mcp`, token: KEY }).search({ query: "q" })).has_more).toBe(true);
  });
});
