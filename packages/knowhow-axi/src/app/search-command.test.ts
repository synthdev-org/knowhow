import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";

import {
  AuthFailureError,
  TransportFailureError,
  UnexpectedResponseShapeError,
  type CallToolResult,
  type McpClientPort,
} from "../adapters/mcp-client.js";
import { execute, type SearchCommandDeps } from "./search-command.js";

const validConfig: SearchCommandDeps["config"] = {
  flags: { mcpUrl: "https://mcp.example.com" },
  env: { KNOWHOW_API_KEY: "test-key" },
};

function depsWithClient(client: McpClientPort): SearchCommandDeps {
  return { mcpClient: () => client, config: validConfig };
}

function neverCalledClient(): McpClientPort {
  return {
    callTool: () => Promise.reject(new Error("should not be called — config resolution should short-circuit first")),
  };
}

const COMPACT_FACT_CONTEXT = { trust_tier: 2, sensitivity: "internal", epistemic_status: "stated", scopes: ["global"] };

const FULL_FACT_CONTEXT = {
  ...COMPACT_FACT_CONTEXT,
  asserted_at: "2026-01-01T00:00:00.000Z",
  effective_from: null,
  effective_until: null,
  recurrence: null,
  environment: null,
  region: null,
  components: [],
};

function searchResultFixture(): CallToolResult {
  return {
    content: [{ type: "text", text: "unused — rendering reads structuredContent" }],
    structuredContent: {
      results: [
        {
          ref: "chunk:1",
          content: "x".repeat(500),
          score: 0.9,
          fact_context: FULL_FACT_CONTEXT,
          conflict_flag: null,
          related_entities: [{ ref: "entity:1", name: "Acme", type: "org", rel: "mentions" }],
          content_truncated: true,
          content_full_length: 2400,
          suggested_next: [],
        },
        {
          ref: "chunk:2",
          content: "short",
          score: 0.5,
          fact_context: null,
          conflict_flag: null,
          content_truncated: false,
          content_full_length: 5,
          suggested_next: [],
        },
      ],
      next_cursor: null,
      has_more: false,
    },
  };
}

describe("search-command execute", () => {
  it("with --json, returns exit 0 and the untouched raw tool result via bare JSON.stringify (R1.1)", async () => {
    const result: CallToolResult = { content: [{ type: "text", text: "hello" }] };
    const deps = depsWithClient({ callTool: async (name, args) => {
      expect(name).toBe("knowhow_search");
      expect(args).toEqual({ query: "how does tenant isolation work" });
      return result;
    } });

    const outcome = await execute({ query: "how does tenant isolation work" }, deps, { json: true });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(JSON.stringify(result, null, 2));
    expect(outcome.stderr).toBeUndefined();
  });

  it("with default options, narrows fact_context, appends a truncation indicator, and TOON-encodes the response", async () => {
    const deps = depsWithClient({ callTool: async () => searchResultFixture() });

    const outcome = await execute({ query: "q" }, deps);

    expect(outcome.exitCode).toBe(0);
    const decoded = decode(outcome.stdout!) as {
      result_count: string;
      results: Array<Record<string, unknown>>;
      has_more: boolean;
      next_cursor: string | null;
      suggestions: string[];
    };
    expect(decoded.result_count).toBe("2 results");
    expect(decoded.results[0].fact_context).toEqual(COMPACT_FACT_CONTEXT);
    expect(decoded.results[0].content).toBe(`${"x".repeat(500)} ...(500/2400 chars)`);
    expect(decoded.results[0]).not.toHaveProperty("related_entities");
    expect(decoded.results[1].fact_context).toBeNull();
    expect(decoded.results[1].content).toBe("short");
    expect(decoded.has_more).toBe(false);
    expect(decoded.next_cursor).toBeNull();
    expect(decoded.suggestions).toEqual([
      "Run 'knowhow-axi fetch chunk:1' for full content",
      "Run 'knowhow-axi related chunk:1' to see connections",
    ]);
  });

  it("renders the definitive '0 results' state for an empty result set (R5.1)", async () => {
    const deps = depsWithClient({
      callTool: async () => ({
        content: [],
        structuredContent: { results: [], next_cursor: null, has_more: false },
      }),
    });

    const outcome = await execute({ query: "q" }, deps);

    const decoded = decode(outcome.stdout!) as { result_count: string; results: unknown[] };
    expect(decoded.result_count).toBe("0 results");
    expect(decoded.results).toEqual([]);
  });

  it("--full includes every raw field per row and bypasses the truncation indicator (R2.3/R3.2)", async () => {
    const deps = depsWithClient({ callTool: async () => searchResultFixture() });

    const outcome = await execute({ query: "q" }, deps, { full: true });

    const decoded = decode(outcome.stdout!) as { results: Array<Record<string, unknown>> };
    expect(decoded.results[0].content).toBe("x".repeat(500));
    expect(decoded.results[0].content_truncated).toBe(true);
    expect(decoded.results[0].content_full_length).toBe(2400);
    expect(decoded.results[0].related_entities).toEqual([{ ref: "entity:1", name: "Acme", type: "org", rel: "mentions" }]);
    // --full-context was NOT passed, so fact_context is still narrowed — the two flags are independent.
    expect(decoded.results[0].fact_context).toEqual(COMPACT_FACT_CONTEXT);
  });

  it("--full-context restores the full fact_context shape independently of --full (R2.2)", async () => {
    const deps = depsWithClient({ callTool: async () => searchResultFixture() });

    const outcome = await execute({ query: "q" }, deps, { fullContext: true });

    const decoded = decode(outcome.stdout!) as { results: Array<Record<string, unknown>> };
    expect(decoded.results[0].fact_context).toEqual(FULL_FACT_CONTEXT);
    // --full was NOT passed, so the row is still narrowed to the minimal field set.
    expect(decoded.results[0]).not.toHaveProperty("related_entities");
  });

  it("maps MissingMcpUrlError to exit 64", async () => {
    const deps: SearchCommandDeps = {
      mcpClient: neverCalledClient,
      config: { flags: {}, env: { KNOWHOW_API_KEY: "test-key" } },
    };

    const outcome = await execute({ query: "q" }, deps);

    expect(outcome.exitCode).toBe(64);
    expect(outcome.stderr).toMatch(/mcp-server URL/);
  });

  it("maps MissingCredentialError to exit 11", async () => {
    const deps: SearchCommandDeps = {
      mcpClient: neverCalledClient,
      config: { flags: { mcpUrl: "https://mcp.example.com" }, env: {} },
    };

    const outcome = await execute({ query: "q" }, deps);

    expect(outcome.exitCode).toBe(11);
    expect(outcome.stderr).toMatch(/credential/);
  });

  it("maps InsecureTransportError to exit 64 (pre-flight usage rejection, not a transport failure)", async () => {
    const deps: SearchCommandDeps = {
      mcpClient: neverCalledClient,
      config: { flags: { mcpUrl: "http://mcp.example.com" }, env: { KNOWHOW_API_KEY: "test-key" } },
    };

    const outcome = await execute({ query: "q" }, deps);

    expect(outcome.exitCode).toBe(64);
    expect(outcome.stderr).toMatch(/plaintext/);
  });

  it("maps AuthFailureError to exit 11", async () => {
    const deps = depsWithClient({
      callTool: () => Promise.reject(new AuthFailureError("unauthenticated")),
    });

    const outcome = await execute({ query: "q" }, deps);

    expect(outcome.exitCode).toBe(11);
    expect(outcome.stderr).toMatch(/unauthenticated/);
  });

  it("maps TransportFailureError to exit 10", async () => {
    const deps = depsWithClient({
      callTool: () => Promise.reject(new TransportFailureError("connection refused")),
    });

    const outcome = await execute({ query: "q" }, deps);

    expect(outcome.exitCode).toBe(10);
    expect(outcome.stderr).toMatch(/connection refused/);
  });

  it("maps UnexpectedResponseShapeError to exit 71", async () => {
    const deps = depsWithClient({
      callTool: () => Promise.reject(new UnexpectedResponseShapeError()),
    });

    const outcome = await execute({ query: "q" }, deps);

    expect(outcome.exitCode).toBe(71);
    expect(outcome.stderr).toMatch(/unexpected shape/);
  });

  it("maps a result with a fact_context missing a required compact field to exit 71, instead of crashing or rendering a corrupted field", async () => {
    const deps = depsWithClient({
      callTool: async () => ({
        content: [],
        structuredContent: {
          results: [
            {
              ref: "chunk:1",
              content: "x",
              score: 0.9,
              fact_context: { sensitivity: "internal", epistemic_status: "stated", scopes: ["global"] }, // trust_tier missing
              conflict_flag: null,
              related_entities: [],
              content_truncated: false,
              content_full_length: 1,
              suggested_next: [],
            },
          ],
          has_more: false,
        },
      }),
    });

    const outcome = await execute({ query: "q" }, deps);

    expect(outcome.exitCode).toBe(71);
    expect(outcome.stderr).toMatch(/fact_context/);
    expect(outcome.stderr).toMatch(/trust_tier/);
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["an array", []],
    ["a scalar", "unexpected"],
  ])("maps a successful response whose structuredContent is %s to exit 71, not a silent empty result", async (_label, structuredContent) => {
    const deps = depsWithClient({
      callTool: async () => ({ content: [], structuredContent }) as unknown as CallToolResult,
    });

    const outcome = await execute({ query: "q" }, deps);

    expect(outcome.exitCode).toBe(71);
    expect(outcome.stderr).toMatch(/unexpected shape/);
    expect(outcome.stdout).toBeUndefined();
  });

  describe("Phase 3 — mcp-server/ tool-level error responses (isError: true, not a thrown error)", () => {
    function toolErrorResult(errorCode: string, message: string): CallToolResult {
      return { content: [{ type: "text", text: JSON.stringify({ error_code: errorCode, message }) }], isError: true };
    }

    it.each([
      ["NOT_FOUND", 1],
      ["AMBIGUOUS_REFERENCE", 2],
      ["INVALID_ARGUMENT", 3],
    ] as const)("maps a %s tool-error response to exit %i, with a stderr shape distinct from a transport failure", async (errorCode, code) => {
      const deps = depsWithClient({
        callTool: async () => toolErrorResult(errorCode, `${errorCode} details`),
      });

      const outcome = await execute({ query: "q" }, deps);

      expect(outcome.exitCode).toBe(code);
      expect(outcome.stdout).toBeUndefined();
      expect(outcome.stderr).toBe(`knowhow-axi: ${errorCode}: ${errorCode} details`);
      expect(outcome.stderr).not.toMatch(/^mcp-server (request failed|rejected the request)/);
    });

    it("maps the same tool-error exit code regardless of --json (R6.1 applies to every output mode)", async () => {
      const deps = depsWithClient({
        callTool: async () => toolErrorResult("NOT_FOUND", "not found"),
      });

      const outcome = await execute({ query: "q" }, deps, { json: true });

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toBe("knowhow-axi: NOT_FOUND: not found");
    });

    it("maps an isError: true result with an unparseable body to exit 71 (UNEXPECTED_RESPONSE_SHAPE), not a tool-error code", async () => {
      const deps = depsWithClient({
        callTool: async () => ({ content: [{ type: "text", text: "not json" }], isError: true }),
      });

      const outcome = await execute({ query: "q" }, deps);

      expect(outcome.exitCode).toBe(71);
      expect(outcome.stderr).toMatch(/unexpected shape/);
    });
  });
});

describe("execute - --repo maps to query_context.scopes (spec-agent-notes.md D3)", () => {
  function capture(): { deps: SearchCommandDeps; calls: Array<Record<string, unknown>> } {
    const calls: Array<Record<string, unknown>> = [];
    const deps = depsWithClient({
      callTool: async (_name, args) => {
        calls.push(args);
        return { content: [], structuredContent: { results: [], next_cursor: null, has_more: false } };
      },
    });
    return { deps, calls };
  }

  it("sends query_context.scopes = [note:<slug>] when --repo is given", async () => {
    const { deps, calls } = capture();
    await execute({ query: "q", repo: "acme/payments" }, deps);
    expect(calls[0]).toEqual({ query: "q", query_context: { scopes: ["note:acme/payments"] } });
  });

  it("sends only the query without --repo, and drops an invalid slug rather than sending it", async () => {
    const { deps, calls } = capture();
    await execute({ query: "q" }, deps);
    await execute({ query: "q", repo: "global\nproject:x" }, deps);
    expect(calls).toEqual([{ query: "q" }, { query: "q" }]);
  });
});
