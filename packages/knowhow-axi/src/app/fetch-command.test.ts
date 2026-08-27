import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";

import {
  AuthFailureError,
  LicenseInvalidError,
  TransportFailureError,
  UnexpectedResponseShapeError,
  type CallToolResult,
  type McpClientPort,
} from "../adapters/mcp-client.js";
import { execute, type FetchCommandDeps } from "./fetch-command.js";

const validConfig: FetchCommandDeps["config"] = {
  flags: { mcpUrl: "https://mcp.example.com" },
  env: { KNOWHOW_API_KEY: "test-key" },
};

function depsWithClient(client: McpClientPort): FetchCommandDeps {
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

const LONG_CONTENT = "y".repeat(600);

function chunkDetailFixture(): CallToolResult {
  return {
    content: [{ type: "text", text: "unused — rendering reads structuredContent" }],
    structuredContent: {
      ref: "chunk:1",
      document_ref: "doc:1",
      content: LONG_CONTENT,
      fact_context: FULL_FACT_CONTEXT,
      summary: null,
      conflict_flag: null,
    },
  };
}

describe("fetch-command execute", () => {
  it("with --json, returns exit 0 and the untouched raw tool result via bare JSON.stringify (R1.1)", async () => {
    const result: CallToolResult = { content: [{ type: "text", text: "doc body" }] };
    const deps = depsWithClient({ callTool: async (name, args) => {
      expect(name).toBe("knowhow_fetch");
      expect(args).toEqual({ ref: "doc:3fa85f64-5717-4562-b3fc-2c963f66afa6" });
      return result;
    } });

    const outcome = await execute({ ref: "doc:3fa85f64-5717-4562-b3fc-2c963f66afa6" }, deps, { json: true });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(JSON.stringify(result, null, 2));
    expect(outcome.stderr).toBeUndefined();
  });

  it("with default options, narrows fact_context, truncates content client-side, and TOON-encodes the response", async () => {
    const deps = depsWithClient({ callTool: async () => chunkDetailFixture() });

    const outcome = await execute({ ref: "chunk:1" }, deps);

    expect(outcome.exitCode).toBe(0);
    const decoded = decode(outcome.stdout!) as Record<string, unknown>;
    expect(decoded.fact_context).toEqual(COMPACT_FACT_CONTEXT);
    expect(decoded.content).toBe(`${"y".repeat(500)} ...(500/600 chars)`);
    expect(decoded.ref).toBe("chunk:1");
    // R9.2 — a fetch result is single-object/self-contained; no suggestions field at all.
    expect(decoded).not.toHaveProperty("suggestions");
  });

  it("renders null for a chunk/proposition detail with a null fact_context instead of throwing (ChunkDetail.factContext is nullable)", async () => {
    const deps = depsWithClient({
      callTool: async () => ({
        content: [],
        structuredContent: {
          ref: "chunk:1",
          document_ref: "doc:1",
          content: "short body",
          fact_context: null,
          summary: null,
          conflict_flag: null,
        },
      }),
    });

    const outcome = await execute({ ref: "chunk:1" }, deps);

    expect(outcome.exitCode).toBe(0);
    const decoded = decode(outcome.stdout!) as Record<string, unknown>;
    expect(decoded.fact_context).toBeNull();
  });

  it("omits fact_context entirely for a document detail, which never carries one on the wire", async () => {
    const deps = depsWithClient({
      callTool: async () => ({
        content: [],
        structuredContent: {
          ref: "doc:1",
          title: "Title",
          source: "confluence",
          source_url: null,
          content: "short body",
          updated_at: "2026-01-01T00:00:00.000Z",
          conflict_flag: null,
        },
      }),
    });

    const outcome = await execute({ ref: "doc:1" }, deps);

    const decoded = decode(outcome.stdout!) as Record<string, unknown>;
    expect(decoded).not.toHaveProperty("fact_context");
    expect(decoded.content).toBe("short body");
  });

  it("--full bypasses content truncation, independent of --full-context (R3.2)", async () => {
    const deps = depsWithClient({ callTool: async () => chunkDetailFixture() });

    const outcome = await execute({ ref: "chunk:1" }, deps, { full: true });

    const decoded = decode(outcome.stdout!) as Record<string, unknown>;
    expect(decoded.content).toBe(LONG_CONTENT);
    // --full-context was NOT passed, so fact_context is still narrowed.
    expect(decoded.fact_context).toEqual(COMPACT_FACT_CONTEXT);
  });

  it("--full-context restores the full fact_context shape, independent of --full (R2.2)", async () => {
    const deps = depsWithClient({ callTool: async () => chunkDetailFixture() });

    const outcome = await execute({ ref: "chunk:1" }, deps, { fullContext: true });

    const decoded = decode(outcome.stdout!) as Record<string, unknown>;
    expect(decoded.fact_context).toEqual(FULL_FACT_CONTEXT);
    // --full was NOT passed, so content is still truncated.
    expect(decoded.content).toBe(`${"y".repeat(500)} ...(500/600 chars)`);
  });

  it("maps MissingMcpUrlError to exit 64", async () => {
    const deps: FetchCommandDeps = {
      mcpClient: neverCalledClient,
      config: { flags: {}, env: { KNOWHOW_API_KEY: "test-key" } },
    };

    const outcome = await execute({ ref: "doc:1" }, deps);

    expect(outcome.exitCode).toBe(64);
    expect(outcome.stderr).toMatch(/mcp-server URL/);
  });

  it("maps MissingCredentialError to exit 11", async () => {
    const deps: FetchCommandDeps = {
      mcpClient: neverCalledClient,
      config: { flags: { mcpUrl: "https://mcp.example.com" }, env: {} },
    };

    const outcome = await execute({ ref: "doc:1" }, deps);

    expect(outcome.exitCode).toBe(11);
    expect(outcome.stderr).toMatch(/credential/);
  });

  it("maps InsecureTransportError to exit 64 (pre-flight usage rejection, not a transport failure)", async () => {
    const deps: FetchCommandDeps = {
      mcpClient: neverCalledClient,
      config: { flags: { mcpUrl: "http://mcp.example.com" }, env: { KNOWHOW_API_KEY: "test-key" } },
    };

    const outcome = await execute({ ref: "doc:1" }, deps);

    expect(outcome.exitCode).toBe(64);
    expect(outcome.stderr).toMatch(/plaintext/);
  });

  it("maps AuthFailureError to exit 11", async () => {
    const deps = depsWithClient({
      callTool: () => Promise.reject(new AuthFailureError("unauthenticated")),
    });

    const outcome = await execute({ ref: "doc:1" }, deps);

    expect(outcome.exitCode).toBe(11);
    expect(outcome.stderr).toMatch(/unauthenticated/);
  });

  it("maps LicenseInvalidError to exit 12", async () => {
    const deps = depsWithClient({
      callTool: () => Promise.reject(new LicenseInvalidError("license expired")),
    });

    const outcome = await execute({ ref: "doc:1" }, deps);

    expect(outcome.exitCode).toBe(12);
    expect(outcome.stderr).toBe("license expired");
  });

  it("maps TransportFailureError to exit 10", async () => {
    const deps = depsWithClient({
      callTool: () => Promise.reject(new TransportFailureError("connection refused")),
    });

    const outcome = await execute({ ref: "doc:1" }, deps);

    expect(outcome.exitCode).toBe(10);
    expect(outcome.stderr).toMatch(/connection refused/);
  });

  it("maps UnexpectedResponseShapeError to exit 71", async () => {
    const deps = depsWithClient({
      callTool: () => Promise.reject(new UnexpectedResponseShapeError()),
    });

    const outcome = await execute({ ref: "doc:1" }, deps);

    expect(outcome.exitCode).toBe(71);
    expect(outcome.stderr).toMatch(/unexpected shape/);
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

      const outcome = await execute({ ref: "doc:1" }, deps);

      expect(outcome.exitCode).toBe(code);
      expect(outcome.stdout).toBeUndefined();
      expect(outcome.stderr).toBe(`knowhow-axi: ${errorCode}: ${errorCode} details`);
      expect(outcome.stderr).not.toMatch(/^mcp-server (request failed|rejected the request)/);
    });

    it("maps an isError: true result with an unparseable body to exit 71 (UNEXPECTED_RESPONSE_SHAPE), not a tool-error code", async () => {
      const deps = depsWithClient({
        callTool: async () => ({ content: [{ type: "text", text: "not json" }], isError: true }),
      });

      const outcome = await execute({ ref: "doc:1" }, deps);

      expect(outcome.exitCode).toBe(71);
      expect(outcome.stderr).toMatch(/unexpected shape/);
    });
  });
});
