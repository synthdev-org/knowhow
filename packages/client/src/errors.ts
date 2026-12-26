/* eslint-disable no-unused-vars -- base rule false-positives on TS constructor parameter properties */
// Typed error hierarchy. No error ever carries the credential: messages are built from server
// reasons and fixed strings only.
export class KnowhowError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message);
    this.name = new.target.name;
  }
}

/** Missing/invalid configuration, a plaintext non-loopback URL, or a wrong endpoint path (404). */
export class KnowhowConfigError extends KnowhowError {}

/** 401: missing, malformed, revoked or expired credential. */
export class KnowhowAuthError extends KnowhowError {
  constructor(readonly reason: string, readonly status = 401) {
    super(`knowhow rejected the credential: ${reason}`);
  }
}

/** 403: the credential is valid but may not use this tenant/endpoint (e.g. tenant_unusable). */
export class KnowhowScopeError extends KnowhowError {
  constructor(readonly reason: string, readonly status = 403) {
    super(`knowhow refused access: ${reason}`);
  }
}

/** 429 from a proxy or the notes listener. `retryAfterS` is the server hint, default 5, capped at 3600. */
export class KnowhowRateLimitError extends KnowhowError {
  constructor(readonly retryAfterS: number, readonly errorCode = "rate_limited") {
    super(`rate limited, retry after ${retryAfterS}s`, true);
  }
}

/** 5xx, or a JSON-RPC error response (SearchUnavailable and similar). */
export class KnowhowServerError extends KnowhowError {
  constructor(message: string, readonly status?: number) {
    super(`knowhow server error: ${message}`, true);
  }
}

/** A tool answered with `isError: true`: NOT_FOUND, AMBIGUOUS_REFERENCE, INVALID_ARGUMENT. */
export class KnowhowToolError extends KnowhowError {
  constructor(
    readonly errorCode: string,
    message: string,
    /** Extra fields of the error body, e.g. `candidates` for AMBIGUOUS_REFERENCE. */
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${errorCode}: ${message}`);
  }
}

/** A notes REST error other than auth/scope/rate-limit/5xx (422 validation, 409 limit, 404 disabled...). */
export class KnowhowNotesError extends KnowhowError {
  constructor(
    readonly status: number,
    readonly errorCode: string,
    message: string,
    retryable: boolean,
    readonly field?: string,
    readonly suggestedNext: string[] = [],
    readonly extra: Record<string, unknown> = {},
  ) {
    super(`${errorCode}: ${message}`, retryable);
  }
}

/** Network failure, timeout, abort or blocked redirect. */
export class KnowhowTransportError extends KnowhowError {
  constructor(readonly detail: string, retryable: boolean) {
    super(`knowhow request failed: ${detail}`, retryable);
  }
}

/** The server answered, but not with the documented shape. */
export class KnowhowResponseShapeError extends KnowhowError {
  constructor(what: string) {
    super(`unexpected response shape: ${what}`);
  }
}
