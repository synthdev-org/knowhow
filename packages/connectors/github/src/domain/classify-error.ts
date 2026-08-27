// Maps a GitHub REST API HTTP response (or a network failure) to the typed
// `ConnectorError` kind the runtime dispatches on (spec-connectors.md "The
// Connector SPI" error contract). Pure classification logic — the runtime,
// never this connector, decides what to DO about each kind (backoff,
// reschedule, quarantine); this module's only job is picking the right
// `kind`.
//
// GitHub's rate-limit signaling is quirkier than a plain 429: the PRIMARY
// rate limit (the per-hour request quota) is reported as HTTP 403 with an
// `X-RateLimit-Remaining: 0` header, not 429 — a bare 403 with a nonzero
// remaining count is a genuine authorization failure. GitHub's SECONDARY
// rate limit (abuse detection / concurrency) is also a 403, this time
// carrying a `Retry-After` header instead. A real HTTP 429 also occurs for
// some GitHub endpoints/proxies and is classified the same way as the
// secondary-limit case. Getting this dispatch wrong either quarantines a
// container that's merely rate-limited (an auth false-positive, `auth`
// wrongly triggers a permanent-looking quarantine) or endlessly retries an
// actually-unauthorized container as if it were transient — both are real
// operational defects, not just cosmetic.
import { ConnectorError } from "@knowhow/connectors-runtime";

export interface GitHubErrorHeaders {
  readonly retryAfter: string | null;
  readonly rateLimitRemaining: string | null;
  readonly rateLimitReset: string | null;
}

const NO_HEADERS: GitHubErrorHeaders = { retryAfter: null, rateLimitRemaining: null, rateLimitReset: null };

export function classifyHttpError(
  status: number,
  headers: GitHubErrorHeaders = NO_HEADERS,
  responseBody?: string,
): ConnectorError {
  if (status === 401) {
    return new ConnectorError("auth", "GitHub API authentication failure (HTTP 401)", { cause: responseBody });
  }

  if (status === 403) {
    if (headers.rateLimitRemaining === "0") {
      return new ConnectorError(
        "rate_limited",
        "GitHub API primary rate limit exceeded (HTTP 403, X-RateLimit-Remaining: 0)",
        { retryAfterSeconds: secondsUntilReset(headers.rateLimitReset), cause: responseBody },
      );
    }
    if (headers.retryAfter !== null) {
      return new ConnectorError(
        "rate_limited",
        "GitHub API secondary rate limit exceeded (HTTP 403, Retry-After)",
        { retryAfterSeconds: parseSeconds(headers.retryAfter), cause: responseBody },
      );
    }
    return new ConnectorError("auth", "GitHub API authorization failure (HTTP 403)", { cause: responseBody });
  }

  if (status === 429) {
    return new ConnectorError("rate_limited", "GitHub API rate limit exceeded (HTTP 429)", {
      retryAfterSeconds: parseSeconds(headers.retryAfter),
      cause: responseBody,
    });
  }

  // 408 (request timeout) is also transient-shaped — the caller should never
  // treat it as a permanent no.
  if (status >= 500 || status === 408) {
    return new ConnectorError("transient", `GitHub API transient failure (HTTP ${status})`, { cause: responseBody });
  }

  // Every other 4xx (unknown repo, malformed request, etc.) can never
  // succeed by retrying unchanged.
  return new ConnectorError("permanent", `GitHub API request failure (HTTP ${status})`, { cause: responseBody });
}

export function classifyNetworkError(error: unknown): ConnectorError {
  const message = error instanceof Error ? error.message : String(error);
  return new ConnectorError("transient", `GitHub API network error: ${message}`, { cause: error });
}

function parseSeconds(header: string | null): number | undefined {
  if (header === null) return undefined;
  const parsed = Number.parseInt(header, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** `X-RateLimit-Reset` is a Unix epoch SECONDS timestamp for when the
 *  primary rate limit window resets — converted to a relative
 *  `retryAfterSeconds` (never negative, in case clocks disagree slightly). */
function secondsUntilReset(rateLimitReset: string | null): number | undefined {
  if (rateLimitReset === null) return undefined;
  const resetEpochSeconds = Number.parseInt(rateLimitReset, 10);
  if (!Number.isFinite(resetEpochSeconds)) return undefined;
  const nowEpochSeconds = Math.floor(Date.now() / 1000);
  return Math.max(0, resetEpochSeconds - nowEpochSeconds);
}
