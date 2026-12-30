// Maps a Slack Web API response (or a network failure) to the typed
// `ConnectorError` kind the runtime dispatches on (spec-connectors.md "The
// Connector SPI" error contract). Pure classification logic — the runtime,
// never this connector, decides what to DO about each kind; this module's
// only job is picking the right `kind`.
//
// Slack's Web API is a quirky HTTP citizen: nearly every failure — including
// auth failures and unknown-channel errors — comes back as HTTP 200 with
// `{ ok: false, error: "<code>" }`; only rate limiting reliably surfaces as a
// real HTTP 429 (with a `Retry-After` header). Classification therefore reads
// the JSON body's `error` code first, falling back to the raw HTTP status
// only when the body didn't parse or carried no `error` field.
import { ConnectorError } from "@knowhow/connectors-runtime";

const AUTH_ERROR_CODES = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"]);

const PERMANENT_ERROR_CODES = new Set([
  "channel_not_found",
  "missing_scope",
  "invalid_arguments",
  "invalid_channel",
  "thread_not_found",
  "user_not_found",
]);

export interface SlackApiErrorBody {
  readonly ok: boolean;
  readonly error?: string;
}

function rateLimited(retryAfterHeader: string | null, body?: SlackApiErrorBody): ConnectorError {
  const parsed = retryAfterHeader !== null ? Number.parseInt(retryAfterHeader, 10) : Number.NaN;
  return new ConnectorError("rate_limited", "Slack API rate limit exceeded", {
    retryAfterSeconds: Number.isFinite(parsed) ? parsed : undefined,
    cause: body,
  });
}

function classifyNamedCode(code: string, httpStatus: number, body: SlackApiErrorBody): ConnectorError {
  if (AUTH_ERROR_CODES.has(code)) {
    return new ConnectorError("auth", `Slack API authentication/authorization failure ("${code}")`, { cause: body });
  }
  if (!PERMANENT_ERROR_CODES.has(code) && httpStatus >= 500) {
    return new ConnectorError("transient", `Slack API transient failure ("${code}", HTTP ${httpStatus})`, { cause: body });
  }
  // Any other named error code (unrecognized, but Slack DID understand and
  // reject the request) can never succeed by retrying unchanged.
  return new ConnectorError("permanent", `Slack API request failure ("${code}")`, { cause: body });
}

export function classifySlackApiError(
  httpStatus: number,
  retryAfterHeader: string | null,
  body?: SlackApiErrorBody,
): ConnectorError {
  if (httpStatus === 429 || body?.error === "ratelimited") {
    return rateLimited(retryAfterHeader, body);
  }
  if (body?.error !== undefined) {
    return classifyNamedCode(body.error, httpStatus, body);
  }
  return classifyHttpStatus(httpStatus, body);
}

function classifyHttpStatus(httpStatus: number, body?: SlackApiErrorBody): ConnectorError {
  if (httpStatus >= 500 || httpStatus === 408) {
    return new ConnectorError("transient", `Slack API transient failure (HTTP ${httpStatus})`, { cause: body });
  }
  return new ConnectorError("permanent", `Slack API request failure (HTTP ${httpStatus})`, { cause: body });
}

export function classifyNetworkError(error: unknown): ConnectorError {
  const message = error instanceof Error ? error.message : String(error);
  return new ConnectorError("transient", `Slack API network error: ${message}`, { cause: error });
}
