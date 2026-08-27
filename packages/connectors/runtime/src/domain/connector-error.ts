// The typed error connectors throw (spec-connectors.md "The Connector SPI"
// error contract; plan-phase-3.md's SPI section). A REAL, constructible,
// throwable class — not just a type — since connectors must `throw new
// ConnectorError(...)` and the runtime's retry dispatch (`retry-policy.ts`,
// consumed by a later app-layer stage) switches on `.kind`. A connector that
// catches-and-retries internally instead of throwing this is duplicating
// kernel machinery and is a defect (spec-connectors.md).

/**
 * - `auth` — credentials are invalid/expired/revoked. Not retryable without
 *   operator intervention.
 * - `rate_limited` — the source's rate limit was hit; `retryAfterSeconds` (if
 *   the source told us) says when to try again.
 * - `transient` — a retryable failure with no more specific cause (network
 *   blip, 5xx, timeout).
 * - `permanent` — the request itself can never succeed (e.g. a malformed
 *   container key that will never resolve).
 */
export type ConnectorErrorKind = "auth" | "rate_limited" | "transient" | "permanent";

export class ConnectorError extends Error {
  readonly kind: ConnectorErrorKind;
  /** Only meaningful for `kind: 'rate_limited'`; the source's own retry-after
   *  hint, if it gave one. */
  readonly retryAfterSeconds?: number;

  constructor(
    kind: ConnectorErrorKind,
    message: string,
    opts?: { retryAfterSeconds?: number; cause?: unknown },
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "ConnectorError";
    this.kind = kind;
    if (opts?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = opts.retryAfterSeconds;
    }
  }
}
