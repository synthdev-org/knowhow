import { describe, expect, it } from "vitest";

import { badResponseError, errorBody, errorFromResponse, errorStderrLine, exitCodeForStatus, transportError, UNAUTHENTICATED_MESSAGE } from "./notes-errors.js";

// The spec's "HTTP status to error code to exit code" table, one row per case (spec-agent-notes.md D10).
const TABLE: Array<[number, string, boolean, number]> = [
  [400, "invalid_json", false, 3],
  [401, "unauthenticated", false, 11],
  [403, "tenant_unusable", false, 11],
  [404, "not_found", false, 1],
  [409, "note_limit_reached", false, 3],
  [409, "author_limit_reached", false, 3],
  [413, "too_large", false, 3],
  [415, "unsupported_media_type", false, 3],
  [422, "validation", false, 3],
  [422, "unknown_field", false, 3],
  [422, "possible_secret", false, 3],
  [422, "disputed_not_found", false, 3],
  [429, "rate_limited", true, 10],
  [429, "inbox_backlog", true, 10],
  [500, "internal", false, 70],
  [503, "unavailable", true, 10],
];

describe("errorFromResponse - HTTP to error code to exit code", () => {
  it.each(TABLE)("%i %s -> retryable %s, exit %i", (status, code, retryable, exit) => {
    const e = errorFromResponse(status, { error_code: code, message: "m", retry_after_s: 7 });
    expect(e.errorCode).toBe(code);
    expect(e.retryable).toBe(retryable);
    expect(e.exitCode).toBe(exit);
    expect(e.retryAfterS).toBe(retryable ? 7 : undefined);
    expect(exitCodeForStatus(status)).toBe(exit);
  });

  it("falls back to the status default code when the body is not JSON", () => {
    expect(errorFromResponse(422, undefined).errorCode).toBe("validation");
    expect(errorFromResponse(503, "<html>").errorCode).toBe("unavailable");
    expect(errorFromResponse(502, undefined)).toMatchObject({ retryable: true, exitCode: 10, errorCode: "unavailable" });
    expect(errorFromResponse(418, undefined)).toMatchObject({ retryable: false, exitCode: 3 });
  });

  it("takes retry_after_s from the Retry-After header, bounded, and defaults to 5", () => {
    expect(errorFromResponse(429, {}, "12").retryAfterS).toBe(12);
    expect(errorFromResponse(429, {}, "999999").retryAfterS).toBe(3600);
    expect(errorFromResponse(429, {}, "soon").retryAfterS).toBe(5);
    expect(errorFromResponse(429, { retry_after_s: -3 }).retryAfterS).toBe(5);
  });

  it("401 always carries the fixed text, whatever the server said", () => {
    const e = errorFromResponse(401, { error_code: "unauthenticated", message: "your key knk_x is bad" });
    expect(e.message).toBe(UNAUTHENTICATED_MESSAGE);
    expect(UNAUTHENTICATED_MESSAGE).toBe("key unknown, revoked or expired; check the Agent keys page");
  });

  it("keeps only allow-listed, bounded fields from an untrusted body", () => {
    const e = errorFromResponse(409, {
      error_code: "Bad Code!",
      message: "x".repeat(1000),
      field: "f".repeat(100),
      forget_candidates: ["a", 5, "b".repeat(500), ...Array.from({ length: 50 }, (_, i) => `k${i}`)],
      suggested_next: ["knowhow-axi forget a", 7],
      secret_field: "leak",
    });
    expect(e.errorCode).toBe("conflict");
    expect(e.message).toHaveLength(300);
    expect(e.field).toBeUndefined();
    expect((e.extra?.forget_candidates as string[]).length).toBe(20);
    expect(e.suggestedNext).toEqual(["knowhow-axi forget a"]);
    expect(JSON.stringify(errorBody(e))).not.toContain("leak");
  });
});

describe("error rendering", () => {
  it("body has the wire shape and stderr is one line", () => {
    const e = errorFromResponse(429, { error_code: "rate_limited", message: "slow down", retry_after_s: 2 });
    expect(errorBody(e)).toEqual({ error_code: "rate_limited", message: "slow down", retryable: true, retry_after_s: 2, suggested_next: [] });
    expect(errorStderrLine(e)).toBe("knowhow-axi: rate_limited: slow down");
  });

  it("transport and bad-response errors map to exits 10 and 71", () => {
    expect(transportError("connection refused", true)).toMatchObject({ errorCode: "unreachable", retryable: true, retryAfterS: 5, exitCode: 10 });
    expect(transportError("redirect", false)).toMatchObject({ retryable: false, exitCode: 10 });
    expect(badResponseError().exitCode).toBe(71);
  });
});
