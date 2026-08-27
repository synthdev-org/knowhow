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
import { execute, type RelatedCommandDeps } from "./related-command.js";

const validConfig: RelatedCommandDeps["config"] = {
  flags: { mcpUrl: "https://mcp.example.com" },
  env: { KNOWHOW_API_KEY: "test-key" },
};

function depsWithClient(client: McpClientPort): RelatedCommandDeps {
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

function relatedResultFixture(): CallToolResult {
  return {
    content: [{ type: "text", text: "unused — rendering reads structuredContent" }],
    structuredContent: {
      entity: { ref: "entity:1", name: "Acme Corp", type: "organization" },
      related: [
        {
          entity: { ref: "entity:2", name: "Beta Inc", type: "organization" },
          rel: "mentions",
          weight: 0.8,
          path_depth: 1,
          fact_context: FULL_FACT_CONTEXT,
        },
      ],
    },
  };
}

describe("related-command execute", () => {
  it("with --json, returns exit 0 and the untouched raw tool result via bare JSON.stringify, omitting undefined optional args (R1.1)", async () => {
    const result: CallToolResult = { content: [{ type: "text", text: "related entities" }] };
    const deps = depsWithClient({ callTool: async (name, args) => {
      expect(name).toBe("knowhow_related");
      expect(args).toEqual({ entity_ref: "entity:1" });
      return result;
    } });

    const outcome = await execute({ entityRef: "entity:1" }, deps, { json: true });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(JSON.stringify(result, null, 2));
    expect(outcome.stderr).toBeUndefined();
  });

  it("passes through optional entityType/depth/relFilter as their wire field names", async () => {
    const result: CallToolResult = { content: [] };
    const deps = depsWithClient({ callTool: async (name, args) => {
      expect(name).toBe("knowhow_related");
      expect(args).toEqual({
        entity_ref: "Acme Corp",
        entity_type: "organization",
        depth: 2,
        rel_filter: ["mentions"],
      });
      return result;
    } });

    const outcome = await execute(
      { entityRef: "Acme Corp", entityType: "organization", depth: 2, relFilter: ["mentions"] },
      deps,
      { json: true },
    );

    expect(outcome.exitCode).toBe(0);
  });

  it("with default options, narrows fact_context on every related edge and TOON-encodes the response", async () => {
    const deps = depsWithClient({ callTool: async () => relatedResultFixture() });

    const outcome = await execute({ entityRef: "entity:1" }, deps);

    expect(outcome.exitCode).toBe(0);
    const decoded = decode(outcome.stdout!) as {
      entity: Record<string, unknown>;
      result_count: string;
      related: Array<Record<string, unknown>>;
    };
    expect(decoded.entity).toEqual({ ref: "entity:1", name: "Acme Corp", type: "organization" });
    expect(decoded.result_count).toBe("1 result");
    expect(decoded.related[0].fact_context).toEqual(COMPACT_FACT_CONTEXT);
    expect(decoded.related[0].rel).toBe("mentions");
  });

  it("renders the definitive '0 results' state for an empty related set (R5.1)", async () => {
    const deps = depsWithClient({
      callTool: async () => ({
        content: [],
        structuredContent: { entity: { ref: "entity:1", name: "Acme", type: "organization" }, related: [] },
      }),
    });

    const outcome = await execute({ entityRef: "entity:1" }, deps);

    const decoded = decode(outcome.stdout!) as { result_count: string; related: unknown[] };
    expect(decoded.result_count).toBe("0 results");
    expect(decoded.related).toEqual([]);
  });

  it("renders null for an edge with a null fact_context instead of throwing (RelatedEdge.factContext is nullable)", async () => {
    const deps = depsWithClient({
      callTool: async () => ({
        content: [],
        structuredContent: {
          entity: { ref: "entity:1", name: "Acme", type: "organization" },
          related: [
            { entity: { ref: "entity:2", name: "Beta Inc", type: "organization" }, rel: "mentions", weight: 0.5, path_depth: 1, fact_context: null },
          ],
        },
      }),
    });

    const outcome = await execute({ entityRef: "entity:1" }, deps);

    expect(outcome.exitCode).toBe(0);
    const decoded = decode(outcome.stdout!) as { related: Array<Record<string, unknown>> };
    expect(decoded.related[0].fact_context).toBeNull();
  });

  it("--full-context restores the full fact_context shape on every edge (R2.2)", async () => {
    const deps = depsWithClient({ callTool: async () => relatedResultFixture() });

    const outcome = await execute({ entityRef: "entity:1" }, deps, { fullContext: true });

    const decoded = decode(outcome.stdout!) as { related: Array<Record<string, unknown>> };
    expect(decoded.related[0].fact_context).toEqual(FULL_FACT_CONTEXT);
  });

  it("maps MissingMcpUrlError to exit 64", async () => {
    const deps: RelatedCommandDeps = {
      mcpClient: neverCalledClient,
      config: { flags: {}, env: { KNOWHOW_API_KEY: "test-key" } },
    };

    const outcome = await execute({ entityRef: "entity:1" }, deps);

    expect(outcome.exitCode).toBe(64);
    expect(outcome.stderr).toMatch(/mcp-server URL/);
  });

  it("maps MissingCredentialError to exit 11", async () => {
    const deps: RelatedCommandDeps = {
      mcpClient: neverCalledClient,
      config: { flags: { mcpUrl: "https://mcp.example.com" }, env: {} },
    };

    const outcome = await execute({ entityRef: "entity:1" }, deps);

    expect(outcome.exitCode).toBe(11);
    expect(outcome.stderr).toMatch(/credential/);
  });

  it("maps InsecureTransportError to exit 64 (pre-flight usage rejection, not a transport failure)", async () => {
    const deps: RelatedCommandDeps = {
      mcpClient: neverCalledClient,
      config: { flags: { mcpUrl: "http://mcp.example.com" }, env: { KNOWHOW_API_KEY: "test-key" } },
    };

    const outcome = await execute({ entityRef: "entity:1" }, deps);

    expect(outcome.exitCode).toBe(64);
    expect(outcome.stderr).toMatch(/plaintext/);
  });

  it("maps AuthFailureError to exit 11", async () => {
    const deps = depsWithClient({
      callTool: () => Promise.reject(new AuthFailureError("unauthenticated")),
    });

    const outcome = await execute({ entityRef: "entity:1" }, deps);

    expect(outcome.exitCode).toBe(11);
    expect(outcome.stderr).toMatch(/unauthenticated/);
  });

  it("maps LicenseInvalidError to exit 12", async () => {
    const deps = depsWithClient({
      callTool: () => Promise.reject(new LicenseInvalidError("license expired")),
    });

    const outcome = await execute({ entityRef: "entity:1" }, deps);

    expect(outcome.exitCode).toBe(12);
    expect(outcome.stderr).toBe("license expired");
  });

  it("maps TransportFailureError to exit 10", async () => {
    const deps = depsWithClient({
      callTool: () => Promise.reject(new TransportFailureError("connection refused")),
    });

    const outcome = await execute({ entityRef: "entity:1" }, deps);

    expect(outcome.exitCode).toBe(10);
    expect(outcome.stderr).toMatch(/connection refused/);
  });

  it("maps UnexpectedResponseShapeError to exit 71", async () => {
    const deps = depsWithClient({
      callTool: () => Promise.reject(new UnexpectedResponseShapeError()),
    });

    const outcome = await execute({ entityRef: "entity:1" }, deps);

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

      const outcome = await execute({ entityRef: "entity:1" }, deps);

      expect(outcome.exitCode).toBe(code);
      expect(outcome.stdout).toBeUndefined();
      expect(outcome.stderr).toBe(`knowhow-axi: ${errorCode}: ${errorCode} details`);
      expect(outcome.stderr).not.toMatch(/^mcp-server (request failed|rejected the request)/);
    });

    it("maps an isError: true result with an unparseable body to exit 71 (UNEXPECTED_RESPONSE_SHAPE), not a tool-error code", async () => {
      const deps = depsWithClient({
        callTool: async () => ({ content: [{ type: "text", text: "not json" }], isError: true }),
      });

      const outcome = await execute({ entityRef: "entity:1" }, deps);

      expect(outcome.exitCode).toBe(71);
      expect(outcome.stderr).toMatch(/unexpected shape/);
    });
  });
});
