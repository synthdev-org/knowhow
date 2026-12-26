// Shared fetch plumbing: redirects are never followed, the caller's AbortSignal and the timeout
// are merged, and failures are classified without ever echoing a credential.
import { KnowhowTransportError } from "./errors.js";

/** Returns a fetch that refuses redirects and applies `signal` on top of any per-call signal. */
export function guardedFetch(base: typeof fetch, signal: AbortSignal): typeof fetch {
  return async (input, init) => {
    const merged = init?.signal ? AbortSignal.any([init.signal, signal]) : signal;
    const res = await base(input, { ...init, signal: merged, redirect: "manual" });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      throw new KnowhowTransportError("the service answered with a redirect, which is never followed", false);
    }
    return res;
  };
}

/** One signal for a whole call: the timeout plus an optional caller signal. */
export function callSignal(timeoutMs: number, user?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return user ? AbortSignal.any([user, timeout]) : timeout;
}

function causeCode(cause: unknown): unknown {
  const inner = cause instanceof Error ? cause.cause : undefined;
  return typeof inner === "object" && inner !== null ? (inner as { code?: unknown }).code : undefined;
}

function fromErrorCode(code: unknown): KnowhowTransportError | undefined {
  if (code === "ECONNREFUSED") return new KnowhowTransportError("connection refused", true);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new KnowhowTransportError("DNS resolution failed", true);
  if (typeof code === "string" && /CERT|TLS|SELF_SIGNED/.test(code)) return new KnowhowTransportError("TLS handshake failed", false);
  return undefined;
}

/** Maps a thrown low-level failure to a KnowhowTransportError. */
export function toTransportError(cause: unknown, timeoutMs: number, user?: AbortSignal): KnowhowTransportError {
  if (cause instanceof KnowhowTransportError) return cause;
  if (user?.aborted) return new KnowhowTransportError("aborted by caller", false);
  if (cause instanceof DOMException && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
    return new KnowhowTransportError(`timed out after ${timeoutMs}ms`, true);
  }
  const code = causeCode(cause);
  const byCode = fromErrorCode(code);
  if (byCode) return byCode;
  // Only genuine network failures retry; SDK content-type/parse errors are permanent misconfiguration.
  if (isNetworkFailure(cause, code)) return new KnowhowTransportError("connection failed", true);
  return new KnowhowTransportError("unexpected non-MCP response", false);
}

const NETWORK_CODES = /^(ECONN|ETIMEDOUT|EPIPE|EHOST|ENET|UND_ERR)/;
function isNetworkFailure(cause: unknown, code: unknown): boolean {
  if (typeof code === "string" && NETWORK_CODES.test(code)) return true;
  return cause instanceof TypeError; // undici's "fetch failed"
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Retry-After seconds from a header or body value: default 5, capped at 3600. */
export function retryAfterSeconds(...candidates: unknown[]): number {
  for (const c of candidates) {
    const n = typeof c === "number" ? c : typeof c === "string" ? Number(c) : NaN;
    if (Number.isFinite(n) && n >= 0) return Math.min(Math.ceil(n), 3600);
  }
  return 5;
}
