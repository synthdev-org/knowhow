import { KnowhowConfigError } from "./errors.js";

export const DEFAULT_TIMEOUT_MS = 15_000;

export type ClientOptions = {
  /** Full MCP endpoint URL, e.g. https://host/mcp (KNOWHOW_MCP_URL). */
  baseUrl: string;
  /** Base of the notes listener, e.g. https://host/agent-notes (KNOWHOW_NOTES_URL). Optional. */
  notesUrl?: string;
  /** agent_note_key for the notes listener (KNOWHOW_NOTES_KEY). Never sent to baseUrl. */
  notesKey?: string;
  timeoutMs?: number;
  /** Injectable fetch (tests, proxies). Redirects are still never followed. */
  fetch?: typeof fetch;
} & ({ apiKey: string; token?: never } | { token: string; apiKey?: never });

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Parses and vets a service URL: http(s) only, plaintext http only to loopback. */
export function parseServiceUrl(raw: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new KnowhowConfigError(`${what} is not a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new KnowhowConfigError(`${what} must be http or https`);
  }
  // fetch refuses a URL with credentials; a TypeError there would read as a retryable network failure.
  if (url.username !== "" || url.password !== "") {
    throw new KnowhowConfigError(`${what} must not carry credentials`);
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (url.protocol === "http:" && !LOOPBACK.has(host)) {
    throw new KnowhowConfigError(`${what} uses plain http to a non-loopback host; use https`);
  }
  return url;
}

export function resolveTimeout(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

/**
 * Builds ClientOptions from environment variables. Only called explicitly; the library never
 * reads `process.env` on its own. Names match knowhow-axi.
 */
export function fromEnv(env: Record<string, string | undefined> = process.env): ClientOptions {
  const baseUrl = env.KNOWHOW_MCP_URL;
  const apiKey = env.KNOWHOW_API_KEY;
  if (!baseUrl) throw new KnowhowConfigError("set KNOWHOW_MCP_URL");
  if (!apiKey) throw new KnowhowConfigError("set KNOWHOW_API_KEY");
  const timeout = Number(env.KNOWHOW_AXI_TIMEOUT_MS);
  return {
    baseUrl,
    apiKey,
    ...(env.KNOWHOW_NOTES_URL && { notesUrl: env.KNOWHOW_NOTES_URL }),
    ...(env.KNOWHOW_NOTES_KEY && { notesKey: env.KNOWHOW_NOTES_KEY }),
    ...(env.KNOWHOW_AXI_TIMEOUT_MS && { timeoutMs: resolveTimeout(timeout) }),
  };
}
