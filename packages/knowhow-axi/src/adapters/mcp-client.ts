// The ONE file in this package allowed to import @modelcontextprotocol/sdk
// (docs/plans/plan-deliver-axi-cli.md Phase 1 step 11) — wraps the SDK's
// `Client` + `StreamableHTTPClientTransport`, reusing the exact construction
// packages/mcp-server/src/adapters/http/mcp-http-server.integration.test.ts
// already exercises server-side.
//
// Four deliberate hardening details beyond a bare pass-through, each
// verified against the ACTUALLY INSTALLED SDK source
// (@modelcontextprotocol/sdk@1.29.0's dist/esm/client/streamableHttp.js and
// shared/protocol.js — read directly as part of building this file, not
// assumed):
//
// 1. Redirect-downgrade fix: the transport is constructed with
//    `fetch: noRedirectFetch` (@knowhow/net-guards), NOT
//    `requestInit: { redirect: "manual" }`. Verified: all three of the
//    transport's internal fetch call sites (`send()`, `terminateSession()`,
//    `_startOrAuthSse()`) read `this._fetch ?? fetch` — `this._fetch` is
//    `opts.fetch` — so overriding `opts.fetch` closes the downgrade gap on
//    every path. `requestInit` is spread into the `init` object in `send()`
//    and `terminateSession()` only; `_startOrAuthSse()` (the GET
//    SSE-stream-open call, which `send()` fires unawaited on every
//    `notifications/initialized` — i.e. every `Client.connect()`) builds its
//    own `{ method, headers, signal }` object and never spreads
//    `this._requestInit` into it at all, so a `requestInit`-only fix would
//    silently miss that call site.
// 2. HTTP-error translation: a non-2xx response makes the SDK throw a
//    `StreamableHTTPError` (from `send()`) whose `.message` embeds the raw
//    response text as `"Streamable HTTP error: Error POSTing to endpoint:
//    <text>"` and whose `.code` is the HTTP status. `translateThrownError`
//    below extracts and `JSON.parse`s that embedded text and branches on the
//    parsed body's shape — the real shapes
//    packages/mcp-server/src/adapters/http/mcp-http-server.ts actually sends
//    (`{ error: reason }` for 401 via domain/auth-error.ts's `McpAuthError`;
//    `{ error_code: "LICENSE_INVALID", message }` for 402/503 via
//    domain/license-error.ts's `McpLicenseError`) — not the numeric status
//    alone, so this keeps working even if a future status code carries
//    either shape.
// 3. Timeout wiring: one `AbortSignal.timeout(timeoutMs)` is created per
//    `callTool()` invocation and passed as `{ signal }` to BOTH
//    `client.connect()` and `client.callTool()` — a single deadline for the
//    whole round trip, not a fresh budget per call. Verified: `Protocol
//    .request()` (shared/protocol.js) does NOT forward `options.signal` into
//    the transport's own `fetch` call — it only listens for the signal's
//    `abort` event and locally cancels/rejects the pending JSON-RPC request.
//    That still genuinely bounds a hanging server: the client stops waiting
//    at `timeoutMs` regardless of whether the underlying `fetch` ever
//    settles. A signal that fires mid-request surfaces as either an
//    `McpError` with `.code === ErrorCode.RequestTimeout` (the normal path,
//    via `Protocol.request()`'s abort listener) or, if the signal was
//    already aborted by the time a later call reads it, a raw `DOMException`
//    named "TimeoutError" (via `options.signal.throwIfAborted()`) — both
//    checked by `isRequestTimeout` below.
// 4. Response-shape validation: `validateCallToolResult` rejects a resolved
//    `client.callTool()` value that isn't a non-null, non-array object,
//    throwing `UnexpectedResponseShapeError` (exit 71) rather than letting a
//    malformed value reach the caller. In practice, the SDK's own zod
//    `CallToolResultSchema` (extending a `looseObject`) already refuses to
//    resolve a non-object `result` at all, so this is defense-in-depth
//    against a future/altered SDK rather than a currently-reachable gap
//    through the real client — kept anyway per the plan's explicit
//    instruction, and unit-tested directly as a pure function. A distinct,
//    genuinely-reachable path to the same error DOES exist today:
//    `send()` throws `StreamableHTTPError` with the sentinel `.code === -1`
//    when a 2xx response's `content-type` is neither `application/json` nor
//    `text/event-stream` — `translateThrownError` below maps any
//    `StreamableHTTPError` whose `.code` is not a real (>= 300) HTTP error
//    status to `UnexpectedResponseShapeError` too, covering that case.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import { noRedirectFetch, RedirectBlockedError } from "@knowhow/net-guards";

import { isRecord } from "../domain/is-record.js";

const CLIENT_NAME = "knowhow-axi";
const CLIENT_VERSION = "0.0.0";

// The literal text `send()` (dist/esm/client/streamableHttp.js) prepends to
// the raw response body before `StreamableHTTPError`'s own constructor
// prepends "Streamable HTTP error: " on top of that — matched with
// `indexOf`/`slice` rather than `startsWith` so this survives that outer
// wrapping without hard-coding it a second time here. Exported (not just
// module-private) so `mcp-client.test.ts` can assert directly that a REAL
// SDK-thrown message still contains this marker — a tripwire that fails
// loudly and specifically the moment an SDK upgrade rewords it, rather than
// only manifesting indirectly as every 401/402/503 translation test
// silently falling through to "unparseable response" (code-review finding).
export const SEND_ERROR_BODY_MARKER = "Error POSTing to endpoint: ";

export class AuthFailureError extends Error {
  /** The raw `error` field from mcp-server/'s 401 body (e.g. "unauthenticated", "tenant_unusable"). */
  readonly reason: string;

  constructor(reason: string) {
    super(`mcp-server rejected the request: ${reason}`);
    this.name = "AuthFailureError";
    this.reason = reason;
  }
}

export class LicenseInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LicenseInvalidError";
  }
}

export class TransportFailureError extends Error {
  /**
   * A distinct-per-failure-mode string ("timed out after Nms" /
   * "connection refused" / "DNS resolution failed" / "TLS handshake
   * failed" / "connection failed" / "blocked a redirect to an insecure
   * URL" / "unparseable response") — every case here shares exit code 10,
   * but a caller reading stderr (a later phase's `cli.ts`) can still tell
   * the failure modes apart via this field.
   */
  readonly detail: string;

  constructor(detail: string) {
    super(`mcp-server request failed: ${detail}`);
    this.name = "TransportFailureError";
    this.detail = detail;
  }
}

export class UnexpectedResponseShapeError extends Error {
  constructor() {
    super("mcp-server returned a response with an unexpected shape");
    this.name = "UnexpectedResponseShapeError";
  }
}

/** Mirrors the SDK's own `CallToolResult` shape — the plain-data port contract, not the SDK's zod-inferred type. */
export interface CallToolResult {
  content: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpClientPort {
  callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
}

export interface McpClientConfig {
  mcpUrl: URL;
  apiKey: string;
  timeoutMs: number;
}

/**
 * Rejects a resolved `client.callTool()` value that isn't a non-null,
 * non-array object. Exported and independently unit-tested as a pure
 * function (see this file's header comment, hardening detail 4) since the
 * real SDK's own zod validation makes this branch effectively unreachable
 * through a genuinely successful round trip today.
 */
export function validateCallToolResult(value: unknown): CallToolResult {
  if (!isRecord(value)) {
    throw new UnexpectedResponseShapeError();
  }
  return value as unknown as CallToolResult;
}

function parseEmbeddedResponseBody(message: string): unknown {
  const markerIndex = message.indexOf(SEND_ERROR_BODY_MARKER);
  if (markerIndex === -1) {
    return undefined;
  }
  const embedded = message.slice(markerIndex + SEND_ERROR_BODY_MARKER.length);
  try {
    return JSON.parse(embedded);
  } catch {
    return undefined;
  }
}

// Node's `fetch` (undici) throws `TypeError: fetch failed` for every
// low-level network failure, wrapping the real cause in `.cause` — an
// object with a `.code` for the well-known `net`/`tls` error codes below.
// Without inspecting `.cause.code`, every one of these (a refused
// connection, a DNS failure, a bad TLS cert) collapsed into the same
// "connection refused" message, actively misleading a caller trying to
// debug which one actually happened (code-review finding).
const DNS_FAILURE_CODES = new Set(["ENOTFOUND", "EAI_AGAIN"]);
const TLS_FAILURE_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function describeFetchFailure(cause: unknown): string {
  const code = cause instanceof Error && isRecord(cause.cause) ? cause.cause.code : undefined;
  if (code === "ECONNREFUSED") {
    return "connection refused";
  }
  if (typeof code === "string" && DNS_FAILURE_CODES.has(code)) {
    return "DNS resolution failed";
  }
  if (typeof code === "string" && TLS_FAILURE_CODES.has(code)) {
    return "TLS handshake failed";
  }
  // An unrecognized/absent code — genuinely unknown, so don't claim a
  // specific failure mode (like "refused") we haven't confirmed.
  return "connection failed";
}

function isRequestTimeout(cause: unknown): boolean {
  if (cause instanceof McpError && cause.code === ErrorCode.RequestTimeout) {
    return true;
  }
  return cause instanceof DOMException && cause.name === "TimeoutError";
}

/** Extracted from `translateThrownError` (S3776): handles the
 *  `StreamableHTTPError` branch only — a real HTTP error status (>= 300) —
 *  mcp-http-server.ts's own request-edge gates only ever refuse with
 *  401/402/403/503, always spelled as one of the two recognized body shapes
 *  below. Any other `StreamableHTTPError` (the sentinel `code === -1`
 *  "unexpected content type" case, an undefined `code`, or a genuine non-2xx
 *  status carrying neither shape) falls through to the shape/unparseable
 *  branches beneath it. */
function translateStreamableHttpError(cause: StreamableHTTPError): Error {
  if (cause.code === undefined || cause.code < 300) {
    return new UnexpectedResponseShapeError();
  }
  const body = parseEmbeddedResponseBody(cause.message);
  if (isRecord(body) && body.error_code === "LICENSE_INVALID") {
    const message = typeof body.message === "string" ? body.message : cause.message;
    return new LicenseInvalidError(message);
  }
  if (isRecord(body) && typeof body.error === "string") {
    return new AuthFailureError(body.error);
  }
  return new TransportFailureError("unparseable response");
}

/**
 * Translates whatever the SDK throws for a failed `connect()`/`callTool()`
 * call into this file's typed error hierarchy. See this file's header
 * comment for the exact SDK behavior each branch below is verified against.
 */
function translateThrownError(cause: unknown, timeoutMs: number): Error {
  if (cause instanceof RedirectBlockedError) {
    return new TransportFailureError("blocked a redirect to an insecure URL");
  }

  if (isRequestTimeout(cause)) {
    return new TransportFailureError(`timed out after ${timeoutMs}ms`);
  }

  if (cause instanceof StreamableHTTPError) {
    return translateStreamableHttpError(cause);
  }

  return new TransportFailureError(describeFetchFailure(cause));
}

function buildTransport(config: McpClientConfig): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(config.mcpUrl, {
    fetch: noRedirectFetch,
    requestInit: {
      headers: { Authorization: `Bearer ${config.apiKey}` },
    },
  });
}

/**
 * Constructs the adapter implementing `McpClientPort`. Each `callTool()`
 * call is fully self-contained (fresh transport/client, connect, call,
 * close) — matching this CLI's single-invocation-per-process lifecycle, so
 * there is no connection state to manage across calls.
 */
export function createMcpClient(config: McpClientConfig): McpClientPort {
  return {
    async callTool(name, args) {
      const signal = AbortSignal.timeout(config.timeoutMs);
      const client = new Client({ name: CLIENT_NAME, version: CLIENT_VERSION });
      const transport = buildTransport(config);

      try {
        await client.connect(transport, { signal });
        const result = await client.callTool({ name, arguments: args }, undefined, { signal });
        return validateCallToolResult(result);
      } catch (cause) {
        if (cause instanceof UnexpectedResponseShapeError) {
          throw cause;
        }
        throw translateThrownError(cause, config.timeoutMs);
      } finally {
        await client.close().catch(() => undefined);
      }
    },
  };
}
