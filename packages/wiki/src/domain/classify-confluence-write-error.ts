// Maps a Confluence write-API HTTP response (or a network failure) to a
// typed `ConfluenceWriteError` (docs/plans/plan-complete-wiki.md Phase 5).
// Copied/adapted from each connector plugin's own
// `domain/classify-error.ts` (e.g. `packages/connectors/confluence/src/
// domain/classify-error.ts`), not imported across the module boundary —
// consistent with the fact that every one of the four existing connector
// plugins already keeps its own copy of this same shaped logic (confirmed
// at `plan-review` they're genuinely non-identical per-vendor, not
// byte-for-byte duplicates like the SSRF guard was, so this copy doesn't
// warrant the same net-guards-style extraction treatment). Extended with a
// `version_conflict` classification for Confluence's own `409` (optimistic-
// concurrency conflict on `updatePage`) — the one case the read-only
// ingestion connector's classifier never needed.
//
// wiki/ cannot depend on `@knowhow/connectors-runtime` (tools/module-
// graph.json's dependency graph does not grant wiki/ that edge) — so this
// defines its own small, wiki-owned `ConfluenceWriteError` type rather than
// reusing connectors-runtime's `ConnectorError`.
//
// SECURITY (docs/plans/plan-complete-wiki.md "Security review" / Phase 5,
// a `plan-review` finding, pass 2): every classified failure's message
// excludes the `Authorization` header, the raw bearer token, and any raw
// upstream response body — this module never accepts or reads either as an
// input, by construction, so there is nothing for a message here to leak.
// Messages are built entirely from the HTTP status code (and, for 429, the
// numeric `Retry-After` value) — never from response body text, which
// could itself echo back request content. `confluence-write-client.test.ts`
// asserts a simulated 401/403 failure's resulting message contains neither.

export type ConfluenceWriteErrorKind = "auth" | "rate_limited" | "transient" | "version_conflict" | "permanent";

export class ConfluenceWriteError extends Error {
  readonly kind: ConfluenceWriteErrorKind;

  constructor(kind: ConfluenceWriteErrorKind, message: string) {
    super(message);
    this.name = "ConfluenceWriteError";
    this.kind = kind;
  }
}

/**
 * Classifies a non-2xx Confluence write-API response. Deliberately takes
 * ONLY `status` and `retryAfterHeader` — never a response body — so it is
 * structurally impossible for a classified message to echo back upstream
 * response content (see this file's header comment).
 */
export function classifyConfluenceWriteHttpError(status: number, retryAfterHeader: string | null): ConfluenceWriteError {
  if (status === 401 || status === 403) {
    return new ConfluenceWriteError("auth", `Confluence write request failed: authentication/authorization failure (HTTP ${status})`);
  }

  if (status === 409) {
    return new ConfluenceWriteError("version_conflict", "Confluence write request failed: version conflict (HTTP 409)");
  }

  if (status === 429) {
    const parsed = retryAfterHeader !== null ? Number.parseInt(retryAfterHeader, 10) : Number.NaN;
    return new ConfluenceWriteError(
      "rate_limited",
      Number.isFinite(parsed)
        ? `Confluence write request failed: rate limit exceeded (HTTP 429, retry after ${parsed}s)`
        : "Confluence write request failed: rate limit exceeded (HTTP 429)",
    );
  }

  // 408 (request timeout) and 425 (too early) are also transient-shaped —
  // the caller should never have received them as a "permanent" no.
  if (status >= 500 || status === 408 || status === 425) {
    return new ConfluenceWriteError("transient", `Confluence write request failed: transient failure (HTTP ${status})`);
  }

  // Every other 4xx (malformed body, unknown space, etc.) can never
  // succeed by retrying unchanged.
  return new ConfluenceWriteError("permanent", `Confluence write request failed: request failure (HTTP ${status})`);
}

/**
 * Classifies a network-level failure (DNS error, connection refused, or an
 * `AbortController` firing on the request timeout). Only `error.message` —
 * never the raw `error` object itself, and never anything upstream-derived
 * — ever reaches the resulting message (see this file's header comment).
 */
export function classifyConfluenceWriteNetworkError(error: unknown): ConfluenceWriteError {
  const message = error instanceof Error ? error.message : String(error);
  return new ConfluenceWriteError("transient", `Confluence write network error: ${message}`);
}
