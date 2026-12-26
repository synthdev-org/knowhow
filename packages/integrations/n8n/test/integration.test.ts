// Real node + real @knowhow/client + real MCP SDK against a tiny in-process /mcp server.
import { createServer, type Server as Http } from "node:http";
import type { AddressInfo } from "node:net";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Knowhow } from "../nodes/Knowhow/Knowhow.node";
import { ctx } from "./helpers";

const DOC = "123e4567-e89b-12d3-a456-426614174000";
let http: Http;
let url: string;
const calls: { tool: string; args: unknown }[] = [];

function mcp(): Server {
  const s = new Server({ name: "fake", version: "0" }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    calls.push({ tool: req.params.name, args: req.params.arguments });
    const out =
      req.params.name === "knowhow_search"
        ? { results: [{ ref: `doc:${DOC}`, content: "hit", score: 1, fact_context: null, conflict_flag: null, content_truncated: false, content_full_length: 3, suggested_next: [] }], next_cursor: null, has_more: false }
        : { ref: `doc:${DOC}`, title: "T", source: "s", source_url: null, content: "full text", updated_at: "now", conflict_flag: null };
    return { structuredContent: out, content: [{ type: "text", text: JSON.stringify(out) }] };
  });
  return s;
}

beforeAll(async () => {
  http = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.startsWith("/mcp") || req.headers.authorization !== "Bearer good") {
      res.writeHead(req.headers.authorization === "Bearer good" ? 404 : 401, { "content-type": "application/json" }).end('{"error":"unauthenticated"}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp().connect(t);
    await t.handleRequest(req, res, JSON.parse(Buffer.concat(chunks).toString()));
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
});
afterAll(() => new Promise((r) => http.close(r)));

const run = (apiKey: string, params: Record<string, unknown>[]) => new Knowhow().execute.call(ctx({ baseUrl: url, apiKey }, params));

describe("Knowhow node over a real MCP transport", () => {
  it("search then fetch", async () => {
    const [s] = await run("good", [{ operation: "search", query: "hello", limit: 3, scopes: "project:p" }]);
    expect(s![0]!.json.ref).toBe(`doc:${DOC}`);
    expect(calls.at(-1)).toEqual({ tool: "knowhow_search", args: { query: "hello", limit: 3, query_context: { scopes: ["project:p"] } } });
    const [f] = await run("good", [{ operation: "fetch", ref: `doc:${DOC}` }]);
    expect(f![0]!.json.content).toBe("full text");
  });

  it("a bad key surfaces an auth error without leaking the key", async () => {
    const err = await run("bad-secret-key", [{ operation: "search", query: "x" }]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("bad-secret-key");
  });

  it("remember without notes config fails clearly", async () => {
    await expect(run("good", [{ operation: "remember", key: "a", title: "t", body: "b" }])).rejects.toThrow(/notes/i);
  });
});
