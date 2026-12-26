// REST client for the agent-notes listener. Separate URL and credential from MCP; the notes key
// is only ever sent to the notes URL.
import {
  KnowhowAuthError,
  KnowhowNotesError,
  KnowhowRateLimitError,
  KnowhowResponseShapeError,
  KnowhowScopeError,
  KnowhowServerError,
} from "./errors.js";
import { callSignal, guardedFetch, isRecord, retryAfterSeconds, toTransportError } from "./http.js";
import type { CallOptions } from "./mcp.js";

const MAX_RESPONSE_CHARS = 256 * 1024;

/* eslint-disable no-unused-vars -- base rule false-positives on TS interface signature parameter names */
export interface NotesTransport {
  request(method: "GET" | "PUT" | "DELETE", path: string, opts?: CallOptions & { query?: Record<string, string>; json?: unknown }): Promise<Record<string, unknown>>;
}

/** One path segment; all-dot keys would be normalised away by URL parsing, so escape them. */
export function encodeKey(key: string): string {
  return /^\.+$/.test(key) ? key.replace(/\./g, "%2E") : encodeURIComponent(key);
}

export function classifyNotesFailure(status: number, body: unknown, retryAfter: string | null): Error {
  const b = isRecord(body) ? body : {};
  const code = typeof b.error_code === "string" ? b.error_code : `http_${status}`;
  const message = typeof b.message === "string" ? b.message : `HTTP ${status}`;
  if (status === 401) return new KnowhowAuthError(code);
  if (status === 403) return new KnowhowScopeError(code);
  if (status === 429) return new KnowhowRateLimitError(retryAfterSeconds(b.retry_after_s, retryAfter), code);
  if (status >= 500) return new KnowhowServerError(`${code}: ${message}`, status);
  const { error_code, message: _m, field, retryable, retry_after_s, suggested_next, ...extra } = b;
  void error_code, _m, retry_after_s;
  return new KnowhowNotesError(
    status,
    code,
    message,
    retryable === true,
    typeof field === "string" ? field : undefined,
    Array.isArray(suggested_next) ? suggested_next.filter((s): s is string => typeof s === "string") : [],
    extra,
  );
}

function parseBody(text: string): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

export function createNotesTransport(config: { baseUrl: URL; key: string; fetchImpl: typeof fetch; timeoutMs: number }): NotesTransport {
  const base = config.baseUrl.href.replace(/\/+$/, "");
  return {
    async request(method, path, opts = {}) {
      const signal = callSignal(config.timeoutMs, opts.signal);
      const qs = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : "";
      let res: Response;
      let text: string;
      try {
        res = await guardedFetch(config.fetchImpl, signal)(`${base}${path}${qs}`, {
          method,
          headers: {
            authorization: `Bearer ${config.key}`,
            accept: "application/json",
            ...(opts.json !== undefined && { "content-type": "application/json" }),
          },
          ...(opts.json !== undefined && { body: JSON.stringify(opts.json) }),
        });
        text = await res.text();
      } catch (cause) {
        throw toTransportError(cause, config.timeoutMs, opts.signal);
      }
      // shortcut: the cap is checked after buffering, fine for a 64 KiB-bounded API; stream it if limits grow.
      if (text.length > MAX_RESPONSE_CHARS) throw new KnowhowResponseShapeError("response larger than 256 KiB");
      const body = parseBody(text);
      if (!res.ok) throw classifyNotesFailure(res.status, body, res.headers.get("retry-after"));
      if (!isRecord(body)) throw new KnowhowResponseShapeError("notes response is not a JSON object");
      return body;
    },
  };
}
