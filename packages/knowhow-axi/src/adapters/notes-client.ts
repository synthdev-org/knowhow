/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// HTTP client for the notes listener (spec-agent-notes.md "HTTP and CLI surface"). Thin on purpose: it sends
// one request and returns `{status, body}`; the status-to-exit-code mapping is pure and lives in
// `domain/notes-errors.ts`. Two protections for the bearer key: redirects are never followed
// (`noRedirectFetch`), and the key appears in no error message or thrown detail.
import { capResponseBody, noRedirectFetch, RedirectBlockedError } from "@knowhow/net-guards";

const MAX_RESPONSE_BYTES = 256 * 1024;

export class NotesTransportError extends Error {
  constructor(
    readonly detail: string,
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    readonly retryable: boolean,
  ) {
    super(`notes request failed: ${detail}`);
    this.name = "NotesTransportError";
  }
}

export interface NotesRequest {
  method: "GET" | "PUT" | "DELETE";
  /** Path below the base URL, already encoded, e.g. `/v1/notes/payments%2Fretry`. */
  path: string;
  query?: Record<string, string>;
  json?: unknown;
}

export interface NotesResponse {
  status: number;
  /** Parsed JSON, or undefined when the body was empty or not JSON. */
  body: unknown;
  retryAfter?: string;
}

export interface NotesClientPort {
  request(req: NotesRequest): Promise<NotesResponse>;
}

export interface NotesClientConfig {
  baseUrl: URL;
  key: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

// #lizard forgives
function describeFailure(cause: unknown, timeoutMs: number): NotesTransportError {
  if (cause instanceof RedirectBlockedError) return new NotesTransportError("the service answered with a redirect, which is never followed", false);
  if (cause instanceof DOMException && (cause.name === "TimeoutError" || cause.name === "AbortError")) return new NotesTransportError(`timed out after ${timeoutMs}ms`, true);
  const code = cause instanceof Error && typeof cause.cause === "object" && cause.cause !== null ? (cause.cause as { code?: unknown }).code : undefined;
  if (code === "ECONNREFUSED") return new NotesTransportError("connection refused", true);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new NotesTransportError("DNS resolution failed", true);
  return new NotesTransportError("connection failed", true);
}

export function createNotesClient(config: NotesClientConfig): NotesClientPort {
  const doFetch = config.fetchImpl ?? noRedirectFetch;
  // The base path survives (a reverse proxy may mount the listener under a prefix).
  const base = config.baseUrl.href.replace(/\/+$/, "");
  return {
    async request(req) {
      const qs = req.query ? `?${new URLSearchParams(req.query).toString()}` : "";
      try {
        const res = capResponseBody(
          await doFetch(`${base}${req.path}${qs}`, {
            method: req.method,
            headers: {
              authorization: `Bearer ${config.key}`,
              accept: "application/json",
              ...(req.json !== undefined && { "content-type": "application/json" }),
            },
            ...(req.json !== undefined && { body: JSON.stringify(req.json) }),
            signal: AbortSignal.timeout(config.timeoutMs),
          }),
          MAX_RESPONSE_BYTES,
        );
        const text = await res.text();
        let body: unknown;
        try {
          body = text.length > 0 ? JSON.parse(text) : undefined;
        } catch {
          body = undefined;
        }
        return { status: res.status, body, retryAfter: res.headers.get("retry-after") ?? undefined };
      } catch (cause) {
        throw describeFailure(cause, config.timeoutMs);
      }
    },
  };
}
