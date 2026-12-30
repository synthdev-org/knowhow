// HTTP status / network failure -> `ConnectorError` kind. Messages hold the
// status and request path only: response bodies and fetch errors can quote the
// request headers, and with them the token.
import { ConnectorError } from "@knowhow/connectors-runtime";

const TRANSIENT_STATUSES = new Set([408, 409, 425]);

export function classifyHttpError(status: number, retryAfterHeader: string | null, path: string): ConnectorError {
  const message = `Notion API HTTP ${status} on ${path}`;
  if (status === 401 || status === 403) return new ConnectorError("auth", message);
  if (status === 429) {
    const seconds = Number.parseInt(retryAfterHeader ?? "", 10);
    return new ConnectorError("rate_limited", message, { retryAfterSeconds: Number.isFinite(seconds) ? seconds : undefined });
  }
  if (status >= 500 || TRANSIENT_STATUSES.has(status)) return new ConnectorError("transient", message);
  return new ConnectorError("permanent", message);
}

export function classifyNetworkError(error: unknown, path: string): ConnectorError {
  const name = error instanceof Error ? error.name : "unknown";
  return new ConnectorError("transient", `Notion API request failed (${name}) on ${path}`);
}
