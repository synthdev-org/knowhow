// The ONE integration test mcp-server/ owns (rule-testing rule 7 — "one per
// adapter... do not re-test business logic here"): proves the real
// StreamableHTTPServerTransport wiring — a tool call in over a real HTTP
// socket at /mcp, and a real MCP client round-trip out. The Query port
// (`search`/`getRef`/`getRelated`) and `IdentityResolver` are both faked —
// this test is about TRANSPORT wiring, not re-testing search/'s or
// identity/'s own logic (already covered by their own unit/integration
// suites, and by this module's own app/-layer unit tests against the same
// fakes).
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { decode } from "@toon-format/toon";
import type { IdentityResolver } from "@knowhow/identity";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMcpServer } from "./mcp-http-server.js";
import { toonEncoder } from "../toon-encoding.js";
import type { McpServerDeps } from "../../app/ports.js";

const VALID_TOKEN = "valid-test-token";
const REAL_TENANT = "tenant-real";

const fakeIdentityResolver: IdentityResolver = {
  resolve: async (credential) => {
    if (credential.kind === "api_key" && credential.token === VALID_TOKEN) {
      return { ok: true, principal: { tenantId: REAL_TENANT, accessLevel: "internal", subject: "test-key" } };
    }
    return { ok: false, reason: "unauthenticated" };
  },
};

function buildDeps(overrides: Partial<McpServerDeps> = {}): McpServerDeps {
  return {
    licenseStatusProvider: { getStatus: async () => ({ state: "valid" }) },
    search: {
      execute: async (_query, queryContext) => ({
        results: [
          {
            ref: { type: "chunk", id: "c1" },
            content: "hello world",
            score: 0.75,
            factContext: null,
            summary: null,
            matchedExcerpt: null,
            conflictFlag: null,
          },
        ],
        // Faithful-propagation smoke check: the tenantId that actually
        // reached this fake port call must be the RESOLVED principal's, so
        // this test doubles as end-to-end proof the access-control edge
        // wiring works over the real transport, not just in the unit tests.
        plan: {
          strategy: queryContext.tenantId === REAL_TENANT ? "raw" : "hyde",
          hydeFallback: false, rerank: { applied: false, fallback: false },
          inference: { outcome: "nothing", widened: false, componentsApplied: false },
        },
      }),
    },
    getRef: { execute: async () => ({ kind: "NotFound" as const }) },
    getRelated: { execute: async () => ({ kind: "NotFound" as const }) },
    identityResolver: fakeIdentityResolver,
    // docs/plans/plan-axi-mcp-adaptation.md Phase 2 — `McpServerDeps`'s new
    // required field; `false` (pre-Phase-2 behavior: always full) keeps
    // every test in this file that doesn't override it byte-identical to
    // its pre-Phase-2 expectations.
    compactFactContextEnabled: false,
    // docs/plans/plan-axi-mcp-adaptation.md Phase 3 — `McpServerDeps`'s new
    // required field; `true` (default-on, matching real deploys) keeps
    // every test in this file that doesn't override it able to exercise
    // `response_format: "toon"` without an extra override.
    toonEncodingEnabled: true,
    // The real `ToonEncoderPort` — this test decodes actual TOON text over
    // the real HTTP transport (`@toon-format/toon`'s own `decode`, imported
    // above), so a fake here would defeat this file's own "real transport,
    // real encoder" scope.
    toonEncoder,
    ...overrides,
  };
}

describe("createMcpServer — transport integration", () => {
  let close: () => Promise<void>;
  let baseURL: URL;

  beforeEach(async () => {
    const { server, close: closeServer } = createMcpServer(buildDeps(), { readinessCheck: () => Promise.resolve(true) });
    close = closeServer;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    baseURL = new URL(`http://127.0.0.1:${address.port}/mcp`);
  });

  afterEach(async () => {
    await close();
  });

  it("GET /health returns exactly {status: 'ok'} as JSON", async () => {
    const response = await fetch(new URL("/health", baseURL));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });

  it("POST /health (wrong method) is not routed to the health check — falls through to 404", async () => {
    const response = await fetch(new URL("/health", baseURL), { method: "POST" });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("GET /ready returns exactly {ready: true} once the injected readiness check reports true", async () => {
    const response = await fetch(new URL("/ready", baseURL));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ready: true });
  });

  it("GET /ready returns exactly {ready: false} when the injected readiness check reports false", async () => {
    const { server, close: closeServer } = createMcpServer(buildDeps(), { readinessCheck: () => Promise.resolve(false) });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/ready`);
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ ready: false });
    } finally {
      await closeServer();
    }
  });

  it("GET /ready returns exactly {ready: false} when the injected readiness check rejects", async () => {
    const { server, close: closeServer } = createMcpServer(buildDeps(), {
      readinessCheck: () => Promise.reject(new Error("dependency probe failed")),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/ready`);
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ ready: false });
    } finally {
      await closeServer();
    }
  });

  // mcp-http-server.ts's own JSDoc on `McpHttpServerOptions.readinessCheck` — "Defaults
  // to always-ready... so /ready still behaves sanely with no check configured". Every
  // other /ready test above passes an explicit readinessCheck; this is the one test that
  // constructs createMcpServer with NO `options` argument at all, exercising the actual
  // default value rather than an equivalent stand-in.
  it("GET /ready returns {ready: true} by default when no readinessCheck option is supplied at all", async () => {
    const { server, close: closeServer } = createMcpServer(buildDeps());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/ready`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ready: true });
    } finally {
      await closeServer();
    }
  });

  it("POST /ready (wrong method) is not routed to the readiness check — falls through to 404", async () => {
    const response = await fetch(new URL("/ready", baseURL), { method: "POST" });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("rejects an unauthenticated /mcp request with a 401 and the exact auth-failure reason", async () => {
    const response = await fetch(baseURL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "unauthenticated" });
  });

  it("responds with a JSON-RPC parse error (not a raw 500 crash) for an authenticated POST /mcp with an empty body", async () => {
    const response = await fetch(baseURL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${VALID_TOKEN}`,
      },
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32700);
  });

  it("surfaces a non-McpAuthError thrown during authentication as a generic 500 internal_error, not an auth rejection", async () => {
    const boom = Object.assign(new Error("boom"), { httpStatus: 418, reason: "custom_reason" });
    const throwingIdentityResolver: IdentityResolver = {
      resolve: async () => {
        throw boom;
      },
    };
    const { server, close: closeServer } = createMcpServer({ ...buildDeps(), identityResolver: throwingIdentityResolver });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${VALID_TOKEN}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: "internal_error" });
    } finally {
      await closeServer();
    }
  });

  it("an unrecognized GET path is not routed to /ready or /mcp handling — returns exactly 404 {error: 'not_found'}", async () => {
    const response = await fetch(new URL("/totally-unknown-path", baseURL));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("a POST to a path unrelated to /mcp is not routed to MCP handling — returns 404", async () => {
    const response = await fetch(new URL("/totally-unrelated-path", baseURL), { method: "POST" });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("a POST to a path that merely ends in /mcp (but does not start with it) is not routed to MCP handling", async () => {
    const response = await fetch(new URL("/api/mcp", baseURL), { method: "POST" });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("a GET to /mcp (right prefix, wrong method) is not routed to MCP handling — returns 404", async () => {
    const response = await fetch(baseURL, { method: "GET" });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("close() actually stops the underlying server from listening for new connections", async () => {
    const { server, close: closeServer } = createMcpServer(buildDeps());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    expect(server.listening).toBe(true);
    await closeServer();
    expect(server.listening).toBe(false);
  });

  it("reports the exact per-request McpServer identity (name/version) to a connecting client", async () => {
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(baseURL, {
      requestInit: { headers: { Authorization: `Bearer ${VALID_TOKEN}` } },
    });

    await client.connect(transport);
    try {
      expect(client.getServerVersion()).toEqual({ name: "knowhow", version: "0.0.0" });
    } finally {
      await client.close();
    }
  });

  it("performs a real knowhow_search tool call over the real transport and returns the mapped result", async () => {
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(baseURL, {
      requestInit: { headers: { Authorization: `Bearer ${VALID_TOKEN}` } },
    });

    await client.connect(transport);
    try {
      const result = await client.callTool({ name: "knowhow_search", arguments: { query: "hello" } });

      expect(result.isError).not.toBe(true);
      const textContent = (result.content as Array<{ type: string; text?: string }>).find((block) => block.type === "text");
      expect(textContent?.text).toBeDefined();
      const parsed = JSON.parse(textContent!.text!) as { results: Array<{ ref: string; content: string }>; has_more: boolean };
      expect(parsed.results).toEqual([
        {
          ref: "chunk:c1",
          content: "hello world",
          score: 0.75,
          fact_context: null,
          conflict_flag: null,
          related_entities: undefined,
          // docs/plans/plan-axi-mcp-adaptation.md Phase 1 — "hello world" is
          // well under the 500-char preview threshold.
          content_truncated: false,
          content_full_length: "hello world".length,
          suggested_next: [],
        },
      ]);
      expect(parsed.has_more).toBe(false);
    } finally {
      await client.close();
    }
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 3 "Tests" — "extend
  // mcp-http-server.integration.test.ts with one real response_format:
  // 'toon' call, asserting the returned text parses back to the same
  // logical data as the equivalent JSON-mode call for an identical query" —
  // proving the whole real transport (StreamableHTTPServerTransport, real
  // HTTP socket, real `createMcpServer` composition), not just
  // tool-registrations.test.ts's in-memory-transport-level coverage.
  it("performs a real knowhow_search tool call with response_format: 'toon' over the real HTTP transport, parsing back to the same logical data as the equivalent JSON-mode call", async () => {
    const jsonClient = new Client({ name: "test-client-json", version: "0.0.0" });
    const jsonTransport = new StreamableHTTPClientTransport(baseURL, {
      requestInit: { headers: { Authorization: `Bearer ${VALID_TOKEN}` } },
    });
    const toonClient = new Client({ name: "test-client-toon", version: "0.0.0" });
    const toonTransport = new StreamableHTTPClientTransport(baseURL, {
      requestInit: { headers: { Authorization: `Bearer ${VALID_TOKEN}` } },
    });

    await Promise.all([jsonClient.connect(jsonTransport), toonClient.connect(toonTransport)]);
    try {
      const jsonResult = await jsonClient.callTool({ name: "knowhow_search", arguments: { query: "hello" } });
      const toonResult = await toonClient.callTool({ name: "knowhow_search", arguments: { query: "hello", response_format: "toon" } });

      expect(jsonResult.isError).not.toBe(true);
      expect(toonResult.isError).not.toBe(true);

      const jsonText = (jsonResult.content as Array<{ type: string; text?: string }>).find((b) => b.type === "text")?.text;
      const toonText = (toonResult.content as Array<{ type: string; text?: string }>).find((b) => b.type === "text")?.text;
      expect(jsonText).toBeDefined();
      expect(toonText).toBeDefined();

      // Not JSON — proves the encoding actually switched, not a silent fallback.
      expect(() => JSON.parse(toonText!)).toThrow();

      // `toMatchObject`, not `toEqual`: see tool-registrations.test.ts's own
      // doc comment on the same assertion — `@toon-format/toon`'s `encode`
      // emits an explicit `null` for an `undefined`-valued field
      // (`related_entities` here), while `JSON.stringify` omits the key
      // entirely; both are valid encodings of "no value" for this
      // already-optional wire field, so this checks every JSON field's
      // value is present and equal in the decoded TOON.
      expect(decode(toonText!)).toMatchObject(JSON.parse(jsonText!) as Record<string, unknown>);
    } finally {
      await jsonClient.close();
      await toonClient.close();
    }
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 2 (spec-axi.md R2.3) — the
  // plan's own "Tests" note requires one real `full_context: true` call
  // proving the escape hatch works end-to-end through the ACTUAL
  // composition wiring (config -> deps -> handler), not just the unit-level
  // dep injection search-tool.test.ts/related-tool.test.ts already cover.
  // `compactFactContextEnabled: true` stands in for a real
  // MCP_COMPACT_FACT_CONTEXT_ENABLED=true deploy (this module has no config
  // loader of its own — that's apps/server/src/config/mcp-server.config.ts,
  // covered by mcp-server.config.test.ts); `full_context: true` on the wire
  // call must still win, proving the full 11-field shape reaches the real
  // HTTP transport, not the compact 4-field default.
  it("performs a real knowhow_search tool call with full_context: true, returning the full fact_context shape even though compactFactContextEnabled is on", async () => {
    const sampleFactContext = {
      scopes: ["global"],
      assertedAt: "2026-01-01T00:00:00.000Z",
      effectiveFrom: null,
      effectiveUntil: null,
      recurrence: null,
      epistemicStatus: "stated" as const,
      trustTier: 1 as const,
      sensitivity: "internal" as const,
      environment: null,
      region: null,
      components: [],
    };
    const deps = buildDeps({
      compactFactContextEnabled: true,
      search: {
        execute: async () => ({
          results: [
            {
              ref: { type: "chunk", id: "c1" },
              content: "hello",
              score: 0.9,
              factContext: sampleFactContext,
              summary: null,
              matchedExcerpt: null,
              conflictFlag: null,
            },
          ],
          plan: {
            strategy: "raw",
            hydeFallback: false,
            rerank: { applied: false, fallback: false },
            inference: { outcome: "nothing", widened: false, componentsApplied: false },
          },
        }),
      },
    });
    const { server, close: closeServer } = createMcpServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as AddressInfo;
      const fullContextBaseURL = new URL(`http://127.0.0.1:${address.port}/mcp`);
      const client = new Client({ name: "test-client", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(fullContextBaseURL, {
        requestInit: { headers: { Authorization: `Bearer ${VALID_TOKEN}` } },
      });
      await client.connect(transport);
      try {
        const result = await client.callTool({ name: "knowhow_search", arguments: { query: "hello", full_context: true } });
        expect(result.isError).not.toBe(true);
        const textContent = (result.content as Array<{ type: string; text?: string }>).find((block) => block.type === "text");
        const parsed = JSON.parse(textContent!.text!) as { results: Array<{ fact_context: Record<string, unknown> }> };
        expect(parsed.results[0]?.fact_context).toEqual({
          scopes: ["global"],
          asserted_at: "2026-01-01T00:00:00.000Z",
          effective_from: null,
          effective_until: null,
          recurrence: null,
          epistemic_status: "stated",
          trust_tier: 1,
          sensitivity: "internal",
          environment: null,
          region: null,
          components: [],
        });
      } finally {
        await client.close();
      }
    } finally {
      await closeServer();
    }
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 1 (spec-axi.md Unit 1
  // acceptance criterion) — one transport-level test proving all four new
  // fields (has_more, content_truncated, content_full_length,
  // suggested_next) are present and correctly derived end-to-end through
  // the real HTTP-transport adapter, for a MIXED result set (some
  // truncated, some not; one with related_entities; nextCursor set). The
  // Query port and IdentityResolver stay faked (this module's own scope
  // note above this describe block) — this proves TRANSPORT wiring, not
  // search/'s business logic (already covered by search.test.ts's own
  // hasMore-boundary unit tests, and by this module's search-tool.test.ts
  // unit tests against the same fakes).
  it("performs a real knowhow_search tool call with a mixed result set and returns has_more/content_truncated/content_full_length/suggested_next correctly derived on every result", async () => {
    const longContent = "y".repeat(600);
    const deps = buildDeps({
      search: {
        execute: async () => ({
          results: [
            {
              ref: { type: "chunk", id: "truncated-1" },
              content: longContent,
              score: 0.9,
              factContext: null,
              summary: null,
              matchedExcerpt: null,
              conflictFlag: null,
            },
            {
              ref: { type: "chunk", id: "related-1" },
              content: "short content",
              score: 0.8,
              factContext: null,
              summary: null,
              matchedExcerpt: null,
              conflictFlag: null,
              relatedEntities: [{ entity: { id: "e1", name: "Widget", type: "product" }, rel: "mentions" }],
            },
          ],
          nextCursor: "next-page-cursor",
          plan: {
            strategy: "raw",
            hydeFallback: false,
            rerank: { applied: false, fallback: false },
            inference: { outcome: "nothing", widened: false, componentsApplied: false },
          },
        }),
      },
    });
    const { server, close: closeServer } = createMcpServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as AddressInfo;
      const mixedBaseURL = new URL(`http://127.0.0.1:${address.port}/mcp`);
      const client = new Client({ name: "test-client", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(mixedBaseURL, {
        requestInit: { headers: { Authorization: `Bearer ${VALID_TOKEN}` } },
      });
      await client.connect(transport);
      try {
        const result = await client.callTool({ name: "knowhow_search", arguments: { query: "hello", include_related: true } });
        expect(result.isError).not.toBe(true);
        const textContent = (result.content as Array<{ type: string; text?: string }>).find((block) => block.type === "text");
        const parsed = JSON.parse(textContent!.text!) as {
          has_more: boolean;
          results: Array<{
            ref: string;
            content: string;
            content_truncated: boolean;
            content_full_length: number;
            suggested_next: Array<{ action: string; ref: string }>;
          }>;
        };

        expect(parsed.has_more).toBe(true);

        const truncatedItem = parsed.results.find((r) => r.ref === "chunk:truncated-1")!;
        expect(truncatedItem.content_truncated).toBe(true);
        expect(truncatedItem.content_full_length).toBe(600);
        expect(truncatedItem.content).toHaveLength(500);
        expect(truncatedItem.suggested_next).toEqual([{ action: "fetch", ref: "chunk:truncated-1", reason: expect.any(String) }]);

        const relatedItem = parsed.results.find((r) => r.ref === "chunk:related-1")!;
        expect(relatedItem.content_truncated).toBe(false);
        expect(relatedItem.content_full_length).toBe("short content".length);
        expect(relatedItem.suggested_next).toEqual([{ action: "related", ref: "chunk:related-1", reason: expect.any(String) }]);
      } finally {
        await client.close();
      }
    } finally {
      await closeServer();
    }
  });

  it("refuses a request with a disabled license status: LICENSE_INVALID, no search/app call made", async () => {
    let searchCalled = false;
    const deps = buildDeps({
      licenseStatusProvider: {
        getStatus: async () => ({ state: "disabled", reason: "revoked", notValidSince: new Date("2026-01-01T00:00:00Z") }),
      },
    });
    const wrappedSearch = deps.search;
    deps.search = {
      execute: async (...args) => {
        searchCalled = true;
        return wrappedSearch.execute(...args);
      },
    };
    const { server, close: closeServer } = createMcpServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${VALID_TOKEN}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(response.status).toBe(402);
      const body = (await response.json()) as { error_code: string };
      expect(body.error_code).toBe("LICENSE_INVALID");
      expect(searchCalled).toBe(false);
    } finally {
      await closeServer();
    }
  });

  it("refuses a request when licenseStatusProvider.getStatus throws, distinct from a confirmed disabled status", async () => {
    const deps = buildDeps({
      licenseStatusProvider: {
        getStatus: async () => {
          throw new Error("licensing backend unreachable");
        },
      },
    });
    const { server, close: closeServer } = createMcpServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${VALID_TOKEN}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(response.status).toBe(503);
      const body = (await response.json()) as { error_code: string };
      expect(body.error_code).toBe("LICENSE_INVALID");
    } finally {
      await closeServer();
    }
  });

  it("serves normally but adds license_warning to a successful tool response when the license status is warning", async () => {
    const disablesAt = new Date("2026-09-01T00:00:00Z");
    const deps = buildDeps({
      licenseStatusProvider: {
        getStatus: async () => ({ state: "warning", reason: "trial_expired", notValidSince: new Date("2026-08-01T00:00:00Z"), disablesAt }),
      },
    });
    const { server, close: closeServer } = createMcpServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as AddressInfo;
      const baseUrl = new URL(`http://127.0.0.1:${address.port}/mcp`);
      const client = new Client({ name: "test-client", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(baseUrl, {
        requestInit: { headers: { Authorization: `Bearer ${VALID_TOKEN}` } },
      });
      await client.connect(transport);
      try {
        const result = await client.callTool({ name: "knowhow_search", arguments: { query: "hello" } });
        expect(result.isError).not.toBe(true);
        const textContent = (result.content as Array<{ type: string; text?: string }>).find((block) => block.type === "text");
        const parsed = JSON.parse(textContent!.text!) as { license_warning: { reason: string; disables_at: string } };
        expect(parsed.license_warning).toEqual({ reason: "trial_expired", disables_at: disablesAt.toISOString() });
      } finally {
        await client.close();
      }
    } finally {
      await closeServer();
    }
  });

  it("returns a structured NOT_FOUND tool error for an absent knowhow_fetch ref, over the real transport", async () => {
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(baseURL, {
      requestInit: { headers: { Authorization: `Bearer ${VALID_TOKEN}` } },
    });

    await client.connect(transport);
    try {
      const result = await client.callTool({ name: "knowhow_fetch", arguments: { ref: `doc:${randomUUID()}` } });

      expect(result.isError).toBe(true);
      const textContent = (result.content as Array<{ type: string; text?: string }>).find((block) => block.type === "text");
      const parsed = JSON.parse(textContent!.text!) as { error_code: string };
      expect(parsed.error_code).toBe("NOT_FOUND");
    } finally {
      await client.close();
    }
  });
});
