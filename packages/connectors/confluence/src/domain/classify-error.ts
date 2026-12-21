// Maps a Confluence API HTTP response (or a network failure) to the typed
// `ConnectorError` kind the runtime dispatches on (spec-connectors.md "The
// Connector SPI" error contract; plan-phase-3.md's "Throw ConnectorError
// with the correct kind" instruction). Pure classification logic — the
// runtime, never this connector, decides what to DO about each kind
// (backoff, reschedule, quarantine); this module's only job is picking the
// right `kind`.
import { ConnectorError } from "@knowhow/connectors-runtime";

/**
 * `status`/`retryAfterHeader` come straight off the HTTP response;
 * `responseBody` (best-effort, may be `undefined` if the body couldn't be
 * read) rides along as the error's `cause` for diagnosability, never parsed
 * or interpreted here.
 */
export function classifyHttpError(status: number, retryAfterHeader: string | null, responseBody?: string): ConnectorError {
  if (status === 401 || status === 403) {
    return new ConnectorError("auth", `Confluence API authentication/authorization failure (HTTP ${status})`, {
      cause: responseBody,
    });
  }

  if (status === 429) {
    const parsed = retryAfterHeader !== null ? Number.parseInt(retryAfterHeader, 10) : Number.NaN;
    return new ConnectorError("rate_limited", "Confluence API rate limit exceeded (HTTP 429)", {
      retryAfterSeconds: Number.isFinite(parsed) ? parsed : undefined,
      cause: responseBody,
    });
  }

  // 408 (request timeout) and 425 (too early) are also transient-shaped —
  // the caller should never have received them as a "permanent" no.
  if (status >= 500 || status === 408 || status === 425) {
    return new ConnectorError("transient", `Confluence API transient failure (HTTP ${status})`, { cause: responseBody });
  }

  // Every other 4xx (malformed CQL, unknown space, etc.) can never succeed
  // by retrying unchanged.
  return new ConnectorError("permanent", `Confluence API request failure (HTTP ${status})`, { cause: responseBody });
}

export function classifyNetworkError(error: unknown): ConnectorError {
  // A guarded (project-built) instance refused the host or a redirect: it cannot succeed by retrying, and the text is fixed.
  if (error instanceof Error && (error.name === "RedirectBlockedError" || error.name === "HostNotAllowedError")) {
    return new ConnectorError("permanent", `Confluence API request blocked (${error.name})`);
  }
  // Drop any URL userinfo ("//user:pw@") before the text can reach a status row or a log.
  const message = (error instanceof Error ? error.message : String(error)).replace(/\/\/[^/\s@]*@/g, "//");
  return new ConnectorError("transient", `Confluence API network error: ${message}`, { cause: error });
}
