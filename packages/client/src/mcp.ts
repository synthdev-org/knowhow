// The only file that touches @modelcontextprotocol/sdk. Each call is self-contained (fresh
// client, initialize, call, close), matching the stateless server: no session to manage.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import {
  KnowhowAuthError,
  KnowhowConfigError,
  KnowhowError,
  KnowhowRateLimitError,
  KnowhowResponseShapeError,
  KnowhowScopeError,
  KnowhowServerError,
  KnowhowToolError,
  KnowhowTransportError,
} from "./errors.js";
import { callSignal, guardedFetch, isRecord, retryAfterSeconds, toTransportError } from "./http.js";

export interface CallOptions {
  signal?: AbortSignal;
}

/* eslint-disable no-unused-vars -- base rule false-positives on TS interface signature parameter names */
export interface McpCaller {
  callTool(name: string, args: Record<string, unknown>, opts?: CallOptions): Promise<unknown>;
  readResource(uri: string, opts?: CallOptions): Promise<unknown>;
}

interface EdgeFailure {
  status: number;
  body: unknown;
  retryAfter: string | null;
}

/** Maps an HTTP-level refusal from the MCP edge (before JSON-RPC) to a typed error. */
export function classifyEdgeFailure({ status, body, retryAfter }: EdgeFailure): KnowhowError {
  const reason = isRecord(body) && typeof body.error === "string" ? body.error : `HTTP ${status}`;
  if (status === 401) return new KnowhowAuthError(reason);
  if (status === 403) return new KnowhowScopeError(reason);
  if (status === 404) return new KnowhowConfigError("endpoint not found: check that baseUrl ends in /mcp");
  if (status === 429) return new KnowhowRateLimitError(retryAfterSeconds(retryAfter));
  if (status >= 500) return new KnowhowServerError(reason, status);
  return new KnowhowConfigError(`unexpected response from the MCP endpoint: ${reason}`);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function firstText(result: Record<string, unknown>): string | undefined {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  return isRecord(first) && typeof first.text === "string" ? first.text : undefined;
}

function toolError(text: string | undefined): KnowhowToolError {
  const body = text === undefined ? undefined : parseJson(text);
  if (!isRecord(body) || typeof body.error_code !== "string") {
    return new KnowhowToolError("UNKNOWN", text ?? "tool failed without a body");
  }
  const { error_code, message, ...details } = body;
  return new KnowhowToolError(error_code, typeof message === "string" ? message : "", details);
}

/** Turns a CallToolResult into its JSON payload, or throws KnowhowToolError for `isError`. */
export function unwrapToolResult(result: unknown): unknown {
  if (!isRecord(result)) throw new KnowhowResponseShapeError("tool result is not an object");
  const text = firstText(result);
  if (result.isError === true) throw toolError(text);
  // structuredContent is always the plain object; the text block is the JSON fallback.
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const parsed = text === undefined ? undefined : parseJson(text);
  if (!isRecord(parsed)) throw new KnowhowResponseShapeError("no structuredContent and no JSON text block");
  return parsed;
}

export function createMcpCaller(config: { url: URL; bearer: string; fetchImpl: typeof fetch; timeoutMs: number }): McpCaller {
  // eslint-disable-next-line security-node/detect-unhandled-async-errors -- errors are mapped in the try/catch below
  async function withClient<T>(user: AbortSignal | undefined, run: (client: Client, signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = callSignal(config.timeoutMs, user);
    const guarded = guardedFetch(config.fetchImpl, signal);
    let edge: EdgeFailure | undefined;
    // Record the first non-2xx POST so errors are classified by status, not by SDK message text.
    const recording: typeof fetch = async (input, init) => {
      const res = await guarded(input, init);
      if (!res.ok && init?.method === "POST" && !edge) {
        const text = (await res.clone().text()).slice(0, 4096);
        edge = { status: res.status, body: parseJson(text), retryAfter: res.headers.get("retry-after") };
      }
      return res;
    };
    const client = new Client({ name: "@knowhow/client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(config.url, {
      fetch: recording,
      requestInit: { headers: { Authorization: `Bearer ${config.bearer}` } },
    });
    try {
      await client.connect(transport, { signal });
      return await run(client, signal);
    } catch (cause) {
      if (cause instanceof KnowhowError) throw cause;
      if (edge) throw classifyEdgeFailure(edge);
      if (user?.aborted) throw new KnowhowTransportError("aborted by caller", false);
      if (cause instanceof McpError) {
        if (cause.code === ErrorCode.RequestTimeout) throw new KnowhowTransportError(`timed out after ${config.timeoutMs}ms`, true);
        throw new KnowhowServerError(cause.message);
      }
      const mapped = toTransportError(cause, config.timeoutMs, user);
      // Non-retryable and not a network/TLS/abort case: the endpoint answered with something that is not MCP.
      if (mapped.detail === "unexpected non-MCP response") throw new KnowhowResponseShapeError(cause instanceof Error ? cause.message.slice(0, 200) : "not an MCP response");
      throw mapped;
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  return {
    callTool: (name, args, opts) =>
      withClient(opts?.signal, async (client, signal) => unwrapToolResult(await client.callTool({ name, arguments: args }, undefined, { signal }))),
    readResource: (uri, opts) =>
      withClient(opts?.signal, async (client, signal) => {
        const res = await client.readResource({ uri }, { signal });
        const first = res.contents[0];
        const parsed = first && "text" in first ? parseJson(first.text) : undefined;
        if (!isRecord(parsed)) throw new KnowhowResponseShapeError("resource has no JSON text content");
        return parsed;
      }),
  };
}
