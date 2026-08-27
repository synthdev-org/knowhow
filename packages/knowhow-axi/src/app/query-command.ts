// Shared config-resolution + mcp-client-call + error-mapping orchestration
// for `search`/`fetch`/`related` (docs/specs/spec-knowhow-axi.md R0.1-R0.3;
// docs/plans/plan-deliver-axi-cli.md Phase 1 step 13, Phase 2/3). The
// concrete tool name, wire args, and response rendering differ per command;
// everything else — `resolveConfig`'s three typed errors, the `isError:
// true` tool-error branch, the `--json` bypass, and `callTool`'s four typed
// errors — was identical, near-verbatim, across all three `app/*-command.ts`
// files before being extracted here (code-review finding). See
// `search-command.ts`'s header comment for the fuller rationale behind this
// shape (`deps.mcpClient` as a factory, why `--json`'s success path is a
// bare `JSON.stringify`, how the rendering pipeline composes `domain/`
// helpers then `adapters/toon-encoding.ts`).
import {
  InsecureTransportError,
  MissingCredentialError,
  MissingMcpUrlError,
  resolveConfig,
  type ConfigEnv,
  type ConfigFlags,
  type ResolvedConfig,
} from "../domain/config.js";
import { exitCodeFor } from "../domain/exit-codes.js";
import { MalformedFactContextError } from "../domain/field-narrowing.js";
import { isRecord } from "../domain/is-record.js";
import { exitCodeForToolError, parseToolErrorFromResult, renderToolErrorStderr } from "../domain/tool-error.js";
import {
  AuthFailureError,
  LicenseInvalidError,
  TransportFailureError,
  UnexpectedResponseShapeError,
  type CallToolResult,
  type McpClientPort,
} from "../adapters/mcp-client.js";
import { encodeToon } from "../adapters/toon-encoding.js";

export interface QueryCommandDeps {
  mcpClient: (config: ResolvedConfig) => McpClientPort;
  config: { flags: ConfigFlags; env: ConfigEnv };
}

/** `--json`/`--full`/`--full-context` — see `cli.ts` for how these are parsed from argv. */
export interface RenderOptions {
  json?: boolean;
  full?: boolean;
  fullContext?: boolean;
}

export interface CommandResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

/**
 * Phase 3 (R6.1/R6.2) — an `isError: true` `CallToolResult` is a normal,
 * successful round trip, not a thrown error, so this is checked right after
 * `client.callTool` resolves, before the `--json` branch, so BOTH output
 * modes get the mapped exit code and structured stderr. A body that doesn't
 * parse into a recognized tool-error shape maps to `UNEXPECTED_RESPONSE_SHAPE`
 * (71) — "the server sent something unexpected", never one of the three
 * tool-error codes.
 */
function renderToolErrorResult(result: CallToolResult): CommandResult {
  const parsed = parseToolErrorFromResult(result);
  if (parsed === undefined) {
    return {
      exitCode: exitCodeFor("UNEXPECTED_RESPONSE_SHAPE"),
      stderr: "mcp-server returned an error response with an unexpected shape",
    };
  }
  return { exitCode: exitCodeForToolError(parsed), stderr: renderToolErrorStderr(parsed) };
}

/** Extracted from `runQueryCommand`'s `resolveConfig` catch branch (S3776):
 *  maps each of `resolveConfig`'s three typed errors to its documented exit
 *  code, or returns `undefined` for anything else so the caller re-throws
 *  it unchanged. */
function mapResolveConfigError(cause: unknown): CommandResult | undefined {
  if (cause instanceof MissingMcpUrlError) {
    return { exitCode: exitCodeFor("USAGE_ERROR"), stderr: cause.message };
  }
  if (cause instanceof MissingCredentialError) {
    return { exitCode: exitCodeFor("AUTH_FAILURE"), stderr: cause.message };
  }
  if (cause instanceof InsecureTransportError) {
    // A pre-flight usage rejection (the CLI never even attempts a
    // connection), not an mcp-server/-side transport failure — matches
    // the plan's Phase 1 Acceptance criterion (exit 64) and its
    // Compatibility & rollout section, which enumerates 10/11/12/71 as
    // exit codes for "an mcp-server/-side failure" and doesn't include
    // this case there.
    return { exitCode: exitCodeFor("USAGE_ERROR"), stderr: cause.message };
  }
  return undefined;
}

/** Extracted from `runQueryCommand`'s `callTool` catch branch (S3776): maps
 *  each of `McpClientPort.callTool`'s typed errors (plus
 *  `MalformedFactContextError`) to its documented exit code, or returns
 *  `undefined` for anything else so the caller re-throws it unchanged. */
function mapCallToolError(cause: unknown): CommandResult | undefined {
  if (cause instanceof AuthFailureError) {
    return { exitCode: exitCodeFor("AUTH_FAILURE"), stderr: cause.message };
  }
  if (cause instanceof LicenseInvalidError) {
    return { exitCode: exitCodeFor("LICENSE_INVALID"), stderr: cause.message };
  }
  if (cause instanceof TransportFailureError) {
    return { exitCode: exitCodeFor("TRANSPORT_FAILURE"), stderr: cause.message };
  }
  if (cause instanceof UnexpectedResponseShapeError) {
    return { exitCode: exitCodeFor("UNEXPECTED_RESPONSE_SHAPE"), stderr: cause.message };
  }
  if (cause instanceof MalformedFactContextError) {
    return { exitCode: exitCodeFor("UNEXPECTED_RESPONSE_SHAPE"), stderr: cause.message };
  }
  return undefined;
}

/**
 * Resolves config, builds the mcp client for it, calls `toolName`, and maps
 * every typed error `resolveConfig`/`McpClientPort.callTool` can throw onto
 * its documented exit code. Any other (untyped) error is deliberately
 * rethrown — `cli.ts`'s own top-level safety net (Phase 1 step 14) is the
 * one place that maps an unknown escaping error to exit `70`. `render` turns
 * the tool's raw `structuredContent` object into the final rendered shape;
 * this function owns everything around that call (config/transport/error
 * handling, TOON encoding) so each command's own file only ever needs to
 * define its tool name, wire args, and rendering.
 */
export async function runQueryCommand(
  deps: QueryCommandDeps,
  toolName: string,
  toolArgs: Record<string, unknown>,
  options: RenderOptions,
  render: (raw: Record<string, unknown>, options: RenderOptions) => Record<string, unknown>,
): Promise<CommandResult> {
  let resolved: ResolvedConfig;
  try {
    resolved = resolveConfig(deps.config.flags, deps.config.env);
  } catch (cause) {
    const mapped = mapResolveConfigError(cause);
    if (mapped !== undefined) {
      return mapped;
    }
    throw cause;
  }

  const client = deps.mcpClient(resolved);

  try {
    const result = await client.callTool(toolName, toolArgs);
    if (result.isError) {
      return renderToolErrorResult(result);
    }
    if (options.json) {
      return { exitCode: exitCodeFor("SUCCESS"), stdout: JSON.stringify(result, null, 2) };
    }
    if (!isRecord(result.structuredContent)) {
      // mcp-server's own `successResult` unconditionally populates
      // `structuredContent` with a plain object on every non-error response
      // (packages/mcp-server/src/adapters/http/tool-registrations.ts) — a
      // missing/null/array/scalar value here means the response is
      // malformed, not that the query legitimately found nothing. Throwing
      // routes into the catch block below, which already maps this error to
      // exit 71 (code-review finding: this used to silently substitute `{}`,
      // rendering as an empty "0 results" success instead of surfacing the
      // malformed response).
      throw new UnexpectedResponseShapeError();
    }
    const rendered = render(result.structuredContent, options);
    return { exitCode: exitCodeFor("SUCCESS"), stdout: encodeToon(rendered) };
  } catch (cause) {
    const mapped = mapCallToolError(cause);
    if (mapped !== undefined) {
      return mapped;
    }
    throw cause;
  }
}
