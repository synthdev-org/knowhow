// Pure ambient-config resolution (docs/specs/spec-knowhow-axi.md R0.4;
// docs/plans/plan-deliver-axi-cli.md Phase 1 step 12). Takes argv-parsed
// flags and an env object as plain parameters — never reads
// `process.env`/`process.argv` itself, so it stays a pure, unit-testable
// function; `cli.ts` (a later phase) is the one place that reads the real
// process globals and passes them in here.
//
// `DEFAULT_REQUEST_TIMEOUT_MS` mirrors `packages/search/src/app/
// synthesize-answer.ts`'s `ANSWER_SYNTHESIS_TIMEOUT_MS` shape: a named
// exported constant, overridable via `--timeout-ms`/`KNOWHOW_AXI_TIMEOUT_MS`
// rather than a magic number inline (spec-knowhow-axi.md's own Assumptions).
//
// Loopback-only plaintext-HTTP carve-out (spec-knowhow-axi.md's
// "Plaintext-HTTP allowance" assumption): the resolved URL is parsed via
// `new URL(...)` and, when its protocol is `http:`, only allowed through
// when `.hostname` — the URL spec's own already-lowercased parse, so this
// is case-insensitive by construction — is `localhost`/`127.0.0.1`/`[::1]`
// (the IPv6 loopback address; `URL#hostname` always brackets a literal IPv6
// address) once a single trailing dot (the FQDN form, e.g. `localhost.`) is
// stripped. Anything else over `http:` throws `InsecureTransportError`.

export const DEFAULT_REQUEST_TIMEOUT_MS = 15000;

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function normalizeHostname(hostname: string): string {
  const lower = hostname.toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(normalizeHostname(hostname));
}

export class MissingMcpUrlError extends Error {
  constructor() {
    super("No mcp-server URL given: pass --mcp-url or set KNOWHOW_MCP_URL");
    this.name = "MissingMcpUrlError";
  }
}

export class MissingCredentialError extends Error {
  constructor() {
    super("No credential given: set KNOWHOW_API_KEY");
    this.name = "MissingCredentialError";
  }
}

export class InsecureTransportError extends Error {
  /** The rejected URL's `.hostname`, for a caller to report without re-parsing the message. */
  readonly hostname: string;

  constructor(url: URL) {
    super(
      `Refusing to send a credential over plaintext http:// to non-loopback host "${url.hostname}" — ` +
        `use https:// or a loopback address (localhost/127.0.0.1/::1)`,
    );
    this.name = "InsecureTransportError";
    this.hostname = url.hostname;
  }
}

export interface ConfigFlags {
  mcpUrl?: string;
  timeoutMs?: string;
}

export interface ConfigEnv {
  KNOWHOW_MCP_URL?: string;
  KNOWHOW_AXI_TIMEOUT_MS?: string;
  KNOWHOW_API_KEY?: string;
  /** Base URL of the server's skills listener (SKILLS_HTTP_PORT); only `install` reads it. */
  KNOWHOW_SKILLS_URL?: string;
}

export interface ResolvedConfig {
  mcpUrl: URL;
  timeoutMs: number;
  apiKey: string;
}

/**
 * Resolves `--mcp-url`/`KNOWHOW_MCP_URL`, `--timeout-ms`/`KNOWHOW_AXI_TIMEOUT_MS`
 * (default `DEFAULT_REQUEST_TIMEOUT_MS`), and `KNOWHOW_API_KEY` — flag wins
 * over env var wherever both apply. Throws `MissingMcpUrlError`/
 * `MissingCredentialError`/`InsecureTransportError` on the respective
 * failure; never returns a partially-resolved config.
 */
export function resolveConfig(flags: ConfigFlags, env: ConfigEnv): ResolvedConfig {
  const rawUrl = flags.mcpUrl ?? env.KNOWHOW_MCP_URL;
  if (!rawUrl) {
    throw new MissingMcpUrlError();
  }

  const apiKey = env.KNOWHOW_API_KEY;
  if (!apiKey) {
    throw new MissingCredentialError();
  }

  const mcpUrl = new URL(rawUrl);
  if (mcpUrl.protocol === "http:" && !isLoopbackHostname(mcpUrl.hostname)) {
    throw new InsecureTransportError(mcpUrl);
  }

  const timeoutMs = resolveTimeoutMs(flags.timeoutMs ?? env.KNOWHOW_AXI_TIMEOUT_MS);

  return { mcpUrl, timeoutMs, apiKey };
}

function resolveTimeoutMs(raw: string | number | undefined): number {
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_REQUEST_TIMEOUT_MS;
}
