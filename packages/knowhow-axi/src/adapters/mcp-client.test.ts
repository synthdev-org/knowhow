// Unit tests for mcp-client.ts (rule-testing rule 1). Fakes the global
// `fetch` the real `StreamableHTTPClientTransport` calls into — not a
// hand-rolled fake Transport class — since this file's own hardening
// details (redirect-blocking, timeout, HTTP-error translation) all live
// inside the SDK's real fetch call sites; faking at that boundary is what
// actually proves this file's wiring, per rule-testing rule 4's allowance
// for faking vendor-SDK-shaped types this package doesn't own.
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AuthFailureError,
  createMcpClient,
  LicenseInvalidError,
  SEND_ERROR_BODY_MARKER,
  TransportFailureError,
  UnexpectedResponseShapeError,
  validateCallToolResult,
} from "./mcp-client.js";

const CONFIG = { mcpUrl: new URL("http://127.0.0.1:9999/mcp"), apiKey: "test-key", timeoutMs: 200 };

interface JsonRpcRequest {
  id?: number | string;
  method?: string;
  params?: { protocolVersion?: string };
}

function parseBody(init: RequestInit | undefined): JsonRpcRequest {
  return JSON.parse(String(init?.body ?? "{}")) as JsonRpcRequest;
}

/**
 * Handles the `initialize`/`notifications/initialized`/GET-SSE-stream
 * handshake generically and delegates only the `tools/call` POST to
 * `handleToolCall` — every test below cares about the tool-call response,
 * not re-deriving the handshake each time.
 */
function buildFakeFetch(handleToolCall: (req: JsonRpcRequest) => Response | Promise<Response>): typeof fetch {
  return (async (_input: unknown, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET") {
      // "the server does not offer an SSE stream at GET" — an expected, non-error case.
      return new Response(null, { status: 405 });
    }
    const parsed = parseBody(init);
    if (parsed.method === "initialize") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { protocolVersion: parsed.params?.protocolVersion, capabilities: {}, serverInfo: { name: "fake", version: "0.0.0" } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (parsed.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (parsed.method === "tools/call") {
      return handleToolCall(parsed);
    }
    throw new Error(`mcp-client.test.ts fixture: unexpected JSON-RPC method "${String(parsed.method)}"`);
  }) as typeof fetch;
}

function jsonErrorResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected promise to reject, but it resolved");
}

describe("createMcpClient", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("performs a successful tool call and returns the mapped CallToolResult", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      buildFakeFetch((req) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "hello" }] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const client = createMcpClient(CONFIG);
    const result = await client.callTool("knowhow_search", { query: "hello" });

    expect(result.content).toEqual([{ type: "text", text: "hello" }]);
  });

  it("constructs the transport with the redirect-blocking fetch override — a redirect is rejected before reaching the caller", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 302, headers: { location: "http://evil.example/" } }));

    const client = createMcpClient(CONFIG);
    const error = await captureRejection(client.callTool("knowhow_search", { query: "hello" }));

    expect(error).toBeInstanceOf(TransportFailureError);
    expect((error as TransportFailureError).detail).toBe("blocked a redirect to an insecure URL");
  });

  it("bounds a genuinely hanging server via AbortSignal.timeout, distinct from connection-refused", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => undefined));

    const client = createMcpClient({ ...CONFIG, timeoutMs: 20 });
    const error = await captureRejection(client.callTool("knowhow_search", { query: "hello" }));

    expect(error).toBeInstanceOf(TransportFailureError);
    expect((error as TransportFailureError).detail).toBe("timed out after 20ms");
  });

  it("translates a 401 {error: 'unauthenticated'} body to AuthFailureError", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(buildFakeFetch(() => jsonErrorResponse(401, { error: "unauthenticated" })));

    const client = createMcpClient(CONFIG);
    const error = await captureRejection(client.callTool("knowhow_search", { query: "hello" }));

    expect(error).toBeInstanceOf(AuthFailureError);
    expect((error as AuthFailureError).reason).toBe("unauthenticated");
  });

  it("translates a 402 {error_code: 'LICENSE_INVALID', ...} body to LicenseInvalidError", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      buildFakeFetch(() => jsonErrorResponse(402, { error_code: "LICENSE_INVALID", message: "license disabled" })),
    );

    const client = createMcpClient(CONFIG);
    const error = await captureRejection(client.callTool("knowhow_search", { query: "hello" }));

    expect(error).toBeInstanceOf(LicenseInvalidError);
    expect((error as Error).message).toBe("license disabled");
  });

  it("translates a 503 {error_code: 'LICENSE_INVALID', ...} body (getStatus-throws case) to the SAME LicenseInvalidError — proving the translation reads the body shape, not the status", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      buildFakeFetch(() => jsonErrorResponse(503, { error_code: "LICENSE_INVALID", message: "license check failed" })),
    );

    const client = createMcpClient(CONFIG);
    const error = await captureRejection(client.callTool("knowhow_search", { query: "hello" }));

    expect(error).toBeInstanceOf(LicenseInvalidError);
    expect((error as Error).message).toBe("license check failed");
  });

  it("translates an unparseable non-JSON error body to TransportFailureError, never crashing the translation itself", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      buildFakeFetch(() => new Response("<html>Internal Server Error</html>", { status: 500, headers: { "content-type": "text/html" } })),
    );

    const client = createMcpClient(CONFIG);
    const error = await captureRejection(client.callTool("knowhow_search", { query: "hello" }));

    expect(error).toBeInstanceOf(TransportFailureError);
    expect((error as TransportFailureError).detail).toBe("unparseable response");
  });

  it("translates a well-formed JSON error body of an unrecognized shape to TransportFailureError", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(buildFakeFetch(() => jsonErrorResponse(500, { totally: "unrecognized" })));

    const client = createMcpClient(CONFIG);
    const error = await captureRejection(client.callTool("knowhow_search", { query: "hello" }));

    expect(error).toBeInstanceOf(TransportFailureError);
    expect((error as TransportFailureError).detail).toBe("unparseable response");
  });

  it("rejects a genuinely refused connection (fetch throws with cause.code ECONNREFUSED) as TransportFailureError with a connection-refused detail", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      buildFakeFetch(() => {
        throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      }),
    );

    const client = createMcpClient(CONFIG);
    const error = await captureRejection(client.callTool("knowhow_search", { query: "hello" }));

    expect(error).toBeInstanceOf(TransportFailureError);
    expect((error as TransportFailureError).detail).toBe("connection refused");
  });

  it("rejects a DNS resolution failure (fetch throws with cause.code ENOTFOUND) with a distinct DNS-failure detail, not a misleading connection-refused one", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      buildFakeFetch(() => {
        throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
      }),
    );

    const client = createMcpClient(CONFIG);
    const error = await captureRejection(client.callTool("knowhow_search", { query: "hello" }));

    expect(error).toBeInstanceOf(TransportFailureError);
    expect((error as TransportFailureError).detail).toBe("DNS resolution failed");
  });

  it("rejects a TLS handshake failure (fetch throws with cause.code CERT_HAS_EXPIRED) with a distinct TLS-failure detail", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      buildFakeFetch(() => {
        throw new TypeError("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } });
      }),
    );

    const client = createMcpClient(CONFIG);
    const error = await captureRejection(client.callTool("knowhow_search", { query: "hello" }));

    expect(error).toBeInstanceOf(TransportFailureError);
    expect((error as TransportFailureError).detail).toBe("TLS handshake failed");
  });

  it("rejects an unrecognized/absent fetch failure code with a generic 'connection failed' detail, never claiming a specific failure mode it hasn't confirmed", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      buildFakeFetch(() => {
        throw new TypeError("fetch failed");
      }),
    );

    const client = createMcpClient(CONFIG);
    const error = await captureRejection(client.callTool("knowhow_search", { query: "hello" }));

    expect(error).toBeInstanceOf(TransportFailureError);
    expect((error as TransportFailureError).detail).toBe("connection failed");
  });

  it("maps a 2xx response with an unexpected content-type to UnexpectedResponseShapeError, not a transport failure", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      buildFakeFetch(() => new Response("not json", { status: 200, headers: { "content-type": "text/plain" } })),
    );

    const client = createMcpClient(CONFIG);

    await expect(client.callTool("knowhow_search", { query: "hello" })).rejects.toBeInstanceOf(UnexpectedResponseShapeError);
  });
});

describe("SEND_ERROR_BODY_MARKER tripwire", () => {
  // `parseEmbeddedResponseBody` (mcp-client.ts) depends on this exact
  // literal appearing inside the REAL SDK's thrown `StreamableHTTPError`
  // message to recover 401/402/503 bodies. This test drives the actual
  // `@modelcontextprotocol/sdk` transport (not this adapter's translation
  // layer) against a failing POST and asserts the marker is still there —
  // if a future SDK upgrade rewords it, this test fails with a message that
  // says exactly what changed, instead of every AuthFailureError/
  // LicenseInvalidError translation test silently degrading to
  // "unparseable response" with no clue why (code-review finding).
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("the installed SDK's failed-POST error message still contains SEND_ERROR_BODY_MARKER", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");

    vi.spyOn(globalThis, "fetch").mockImplementation(buildFakeFetch(() => jsonErrorResponse(500, { error: "boom" })));

    const client = new Client({ name: "tripwire-test", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(CONFIG.mcpUrl, {});
    await client.connect(transport);
    const error = await captureRejection(client.callTool({ name: "knowhow_search", arguments: {} }));

    expect((error as Error).message).toContain(SEND_ERROR_BODY_MARKER);
  });
});

describe("validateCallToolResult", () => {
  it("returns a non-null, non-array object unchanged", () => {
    const value = { content: [] };
    expect(validateCallToolResult(value)).toBe(value);
  });

  it.each([null, undefined, [], "a string", 42, true])("throws UnexpectedResponseShapeError for %p", (input) => {
    expect(() => validateCallToolResult(input)).toThrow(UnexpectedResponseShapeError);
  });
});
