// Structured `mcp-server/` tool-error response parsing (docs/specs/
// spec-knowhow-axi.md R6.1/R6.2; docs/plans/plan-deliver-axi-cli.md Phase
// 3). A tool-level error (NOT_FOUND/AMBIGUOUS_REFERENCE/INVALID_ARGUMENT) is
// NOT an HTTP error and is NOT thrown by the SDK client — it comes back as a
// completely normal, successful MCP `CallToolResult` with `isError: true`
// and `content[0].text` containing a JSON string of `{ error_code, message,
// ...details }`, the exact shape `packages/mcp-server/src/domain/errors.ts`'s
// `McpToolError` produces via `toToolResult`'s catch clause
// (`packages/mcp-server/src/adapters/http/tool-registrations.ts`).
//
// `knowhow-axi`'s own `client.callTool(...)` calls never send a
// `response_format` field on the wire (see each `app/*-command.ts`'s tool
// args) — `mcp-server/`'s own `resolveResponseFormat` (`responseFormat ??
// "json"`) therefore always defaults to plain JSON for both success AND
// error bodies on every call this CLI makes, so `content[0].text` is always
// JSON here, never TOON — this file only ever needs `JSON.parse`, not
// `@toon-format/toon`'s `decode`. No adapter/vendor-SDK import, so this
// stays in `domain/` per architecture rule 2 (verified by
// `no-adapter-imports.test.ts`, which scans this whole directory).
//
// `parseToolErrorFromResult` takes a structurally-typed `{ content: unknown[] }`
// rather than importing `adapters/mcp-client.ts`'s `CallToolResult` type
// directly — this file needs nothing from that adapter beyond the one field
// shape it already relies on structurally.
import { mapToolError, type ToolErrorKind } from "./exit-codes.js";
import { isRecord } from "./is-record.js";

export interface ParsedToolError {
  errorCode: ToolErrorKind;
  message: string;
}

const TOOL_ERROR_KINDS: readonly ToolErrorKind[] = ["NOT_FOUND", "AMBIGUOUS_REFERENCE", "INVALID_ARGUMENT"];

function isToolErrorKind(value: unknown): value is ToolErrorKind {
  return typeof value === "string" && (TOOL_ERROR_KINDS as readonly string[]).includes(value);
}

/**
 * Parses a `CallToolResult.content[0].text` string into `{ errorCode, message }`.
 * Returns `undefined` for anything that doesn't match the expected shape
 * (unparseable JSON, a missing/unrecognized `error_code`, a non-string
 * `message`) — the caller decides what exit code an unparseable body itself
 * maps to (never one of the three tool-error codes; see
 * `app/*-command.ts`'s `UNEXPECTED_RESPONSE_SHAPE` fallback).
 */
export function parseToolErrorBody(text: string): ParsedToolError | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isToolErrorKind(parsed.error_code) || typeof parsed.message !== "string") {
    return undefined;
  }
  return { errorCode: parsed.error_code, message: parsed.message };
}

/**
 * Extracts and parses the first text content block of an `isError: true`
 * `CallToolResult`. Returns `undefined` if `content[0]` is missing, isn't a
 * text block, or its text doesn't parse into a recognized tool-error body.
 */
export function parseToolErrorFromResult(result: { content: unknown[] }): ParsedToolError | undefined {
  if (!Array.isArray(result.content)) {
    return undefined;
  }
  const first = result.content[0];
  if (!isRecord(first) || typeof first.text !== "string") {
    return undefined;
  }
  return parseToolErrorBody(first.text);
}

/**
 * R6.2 — deliberately distinct in shape from every transport-layer failure
 * message this package already emits (`mcp-server request failed: ...` /
 * `mcp-server rejected the request: ...`), so a caller scripting against
 * stderr can branch between "my request" (1-3) and "the service" (10-12)
 * failure classes without parsing exit codes alone.
 */
export function renderToolErrorStderr(error: ParsedToolError): string {
  return `knowhow-axi: ${error.errorCode}: ${error.message}`;
}

export function exitCodeForToolError(error: ParsedToolError): number {
  return mapToolError(error.errorCode);
}
