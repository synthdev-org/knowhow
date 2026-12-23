/* eslint-disable security/detect-object-injection -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// The spec's "HTTP status to error code to exit code" table (spec-agent-notes.md D10) as pure functions.
// Every error carries `retryable` and, when retryable, `retry_after_s`. The server's body is treated as
// untrusted: only allow-listed fields are kept, each bounded.
import { exitCodeFor } from "./exit-codes.js";
import { isRecord } from "./is-record.js";

export const UNAUTHENTICATED_MESSAGE = "key unknown, revoked or expired; check the Agent keys page";
const DEFAULT_RETRY_AFTER_S = 5;
const MAX_RETRY_AFTER_S = 3600;

export interface NoteCliError {
  errorCode: string;
  message: string;
  field?: string;
  retryable: boolean;
  retryAfterS?: number;
  suggestedNext: string[];
  extra?: Record<string, unknown>;
  exitCode: number;
}

export function exitCodeForStatus(status: number): number {
  if (status === 401 || status === 403) return exitCodeFor("AUTH_FAILURE");
  if (status === 404) return exitCodeFor("NOT_FOUND");
  if (status === 429 || status === 502 || status === 503 || status === 504) return exitCodeFor("TRANSPORT_FAILURE");
  if (status >= 500) return exitCodeFor("INTERNAL_ERROR");
  return exitCodeFor("INVALID_ARGUMENT");
}

const isRetryableStatus = (status: number): boolean => exitCodeForStatus(status) === exitCodeFor("TRANSPORT_FAILURE");

const DEFAULT_CODES: Record<number, string> = {
  400: "invalid_json",
  401: "unauthenticated",
  403: "tenant_unusable",
  404: "not_found",
  409: "conflict",
  413: "too_large",
  415: "unsupported_media_type",
  422: "validation",
  429: "rate_limited",
  500: "internal",
};

const CODE_SHAPE = /^[a-z][a-z0-9_]{0,39}$/;

const boundedStrings = (value: unknown, maxItems: number, maxLen: number): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length <= maxLen).slice(0, maxItems) : [];

function retryAfter(body: Record<string, unknown>, header: string | undefined): number {
  const fromBody = body.retry_after_s;
  const candidate = typeof fromBody === "number" ? fromBody : Number(header);
  return Number.isInteger(candidate) && candidate >= 1 ? Math.min(candidate, MAX_RETRY_AFTER_S) : DEFAULT_RETRY_AFTER_S;
}

/** A non-2xx response (body already JSON-parsed, or undefined when it was not JSON). */
// #lizard forgives
export function errorFromResponse(status: number, rawBody: unknown, retryAfterHeader?: string): NoteCliError {
  const body = isRecord(rawBody) ? rawBody : {};
  const retryable = isRetryableStatus(status);
  const code = typeof body.error_code === "string" && CODE_SHAPE.test(body.error_code) ? body.error_code : (DEFAULT_CODES[status] ?? (retryable ? "unavailable" : "error"));
  const unauthenticated = status === 401;
  const message = unauthenticated
    ? UNAUTHENTICATED_MESSAGE
    : typeof body.message === "string" && body.message.length > 0
      ? body.message.slice(0, 300)
      : `the notes service answered HTTP ${status}`;
  const candidates = boundedStrings(body.forget_candidates, 20, 200);
  const extra: Record<string, unknown> = {
    ...(candidates.length > 0 && { forget_candidates: candidates }),
    ...(typeof body.pattern === "string" && body.pattern.length <= 60 && { pattern: body.pattern }),
  };
  return {
    errorCode: code,
    message,
    ...(typeof body.field === "string" && body.field.length <= 40 && { field: body.field }),
    retryable,
    ...(retryable && { retryAfterS: retryAfter(body, retryAfterHeader) }),
    suggestedNext: unauthenticated ? ["issue a new key on the Agent keys page, then set KNOWHOW_NOTES_KEY"] : boundedStrings(body.suggested_next, 10, 200),
    ...(Object.keys(extra).length > 0 && { extra }),
    exitCode: exitCodeForStatus(status),
  };
}

export function transportError(message: string, retryable: boolean): NoteCliError {
  return {
    errorCode: "unreachable",
    message,
    retryable,
    ...(retryable && { retryAfterS: DEFAULT_RETRY_AFTER_S }),
    suggestedNext: ["check KNOWHOW_NOTES_URL; the notes service may be disabled or down"],
    exitCode: exitCodeFor("TRANSPORT_FAILURE"),
  };
}

export const badResponseError = (): NoteCliError => ({
  errorCode: "bad_response",
  message: "the notes service returned a response with an unexpected shape",
  retryable: false,
  suggestedNext: [],
  exitCode: exitCodeFor("UNEXPECTED_RESPONSE_SHAPE"),
});

export const usageError = (message: string, suggestedNext: string[] = []): NoteCliError => ({
  errorCode: "usage",
  message,
  retryable: false,
  suggestedNext,
  exitCode: exitCodeFor("USAGE_ERROR"),
});

export const validationError = (field: string, message: string, suggestedNext: string[] = []): NoteCliError => ({
  errorCode: "validation",
  message,
  field,
  retryable: false,
  suggestedNext,
  exitCode: exitCodeFor("INVALID_ARGUMENT"),
});

/** The wire object printed on stdout (snake_case, like the server's own error body). */
export function errorBody(e: NoteCliError): Record<string, unknown> {
  return {
    error_code: e.errorCode,
    message: e.message,
    ...(e.field !== undefined && { field: e.field }),
    retryable: e.retryable,
    ...(e.retryAfterS !== undefined && { retry_after_s: e.retryAfterS }),
    ...e.extra,
    suggested_next: e.suggestedNext,
  };
}

/** The single stderr line (D10). */
export const errorStderrLine = (e: NoteCliError): string => `knowhow-axi: ${e.errorCode}: ${e.message}`;
