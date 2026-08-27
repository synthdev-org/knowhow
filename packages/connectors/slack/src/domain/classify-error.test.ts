import { describe, expect, it } from "vitest";

import { classifyNetworkError, classifySlackApiError } from "./classify-error.js";

describe("classifySlackApiError", () => {
  it("classifies 'invalid_auth' as 'auth'", () => {
    expect(classifySlackApiError(200, null, { ok: false, error: "invalid_auth" }).kind).toBe("auth");
  });

  it("classifies 'token_revoked' as 'auth'", () => {
    expect(classifySlackApiError(200, null, { ok: false, error: "token_revoked" }).kind).toBe("auth");
  });

  it("classifies 'not_authed' as 'auth'", () => {
    expect(classifySlackApiError(200, null, { ok: false, error: "not_authed" }).kind).toBe("auth");
  });

  it("classifies 'account_inactive' as 'auth'", () => {
    expect(classifySlackApiError(200, null, { ok: false, error: "account_inactive" }).kind).toBe("auth");
  });

  it("classifies 'token_expired' as 'auth'", () => {
    expect(classifySlackApiError(200, null, { ok: false, error: "token_expired" }).kind).toBe("auth");
  });

  it("produces the exact 'auth' error message including the offending code, and carries the body as cause", () => {
    const body = { ok: false, error: "invalid_auth" };
    const error = classifySlackApiError(200, null, body);

    expect(error.message).toBe('Slack API authentication/authorization failure ("invalid_auth")');
    expect(error.cause).toBe(body);
  });

  it("classifies HTTP 429 as 'rate_limited' and parses Retry-After into retryAfterSeconds", () => {
    const error = classifySlackApiError(429, "30", { ok: false, error: "ratelimited" });

    expect(error.kind).toBe("rate_limited");
    expect(error.retryAfterSeconds).toBe(30);
  });

  it("produces the exact 'rate_limited' error message", () => {
    const error = classifySlackApiError(429, "30", { ok: false, error: "ratelimited" });

    expect(error.message).toBe("Slack API rate limit exceeded");
  });

  it("classifies a body-level 'ratelimited' error even without HTTP 429", () => {
    const error = classifySlackApiError(200, null, { ok: false, error: "ratelimited" });

    expect(error.kind).toBe("rate_limited");
  });

  it("classifies HTTP 429 with no Retry-After header as 'rate_limited' with no retryAfterSeconds", () => {
    const error = classifySlackApiError(429, null);

    expect(error.kind).toBe("rate_limited");
    expect(error.retryAfterSeconds).toBeUndefined();
  });

  it("classifies 'channel_not_found' as 'permanent'", () => {
    expect(classifySlackApiError(200, null, { ok: false, error: "channel_not_found" }).kind).toBe("permanent");
  });

  it("classifies 'missing_scope' as 'permanent'", () => {
    expect(classifySlackApiError(200, null, { ok: false, error: "missing_scope" }).kind).toBe("permanent");
  });

  it.each(["channel_not_found", "missing_scope", "invalid_arguments", "invalid_channel", "thread_not_found", "user_not_found"])(
    "classifies '%s' as 'permanent' even under a 5xx status, because a known-permanent code takes priority over the transient HTTP check",
    (code) => {
      expect(classifySlackApiError(500, null, { ok: false, error: code }).kind).toBe("permanent");
    },
  );

  it("produces the exact 'permanent' error message for a known-permanent code, and carries the body as cause", () => {
    const body = { ok: false, error: "channel_not_found" };
    const error = classifySlackApiError(200, null, body);

    expect(error.message).toBe('Slack API request failure ("channel_not_found")');
    expect(error.cause).toBe(body);
  });

  it("classifies an unrecognized error code with HTTP 500 as 'transient'", () => {
    expect(classifySlackApiError(500, null, { ok: false, error: "internal_error" }).kind).toBe("transient");
  });

  it("produces the exact 'transient' error message for an unrecognized code under a 5xx status, and carries the body as cause", () => {
    const body = { ok: false, error: "internal_error" };
    const error = classifySlackApiError(503, null, body);

    expect(error.message).toBe('Slack API transient failure ("internal_error", HTTP 503)');
    expect(error.cause).toBe(body);
  });

  it("classifies an unrecognized error code with a 2xx status as 'permanent' (Slack understood and rejected it)", () => {
    expect(classifySlackApiError(200, null, { ok: false, error: "some_new_error_code" }).kind).toBe("permanent");
  });

  it("produces the exact 'permanent' error message for an unrecognized code under a non-5xx status, and carries the body as cause", () => {
    const body = { ok: false, error: "some_new_error_code" };
    const error = classifySlackApiError(200, null, body);

    expect(error.message).toBe('Slack API request failure ("some_new_error_code")');
    expect(error.cause).toBe(body);
  });

  it("classifies a bodyless HTTP 500 as 'transient'", () => {
    expect(classifySlackApiError(500, null).kind).toBe("transient");
  });

  it("produces the exact 'transient' error message for a bodyless 5xx/408 status", () => {
    expect(classifySlackApiError(503, null).message).toBe("Slack API transient failure (HTTP 503)");
  });

  it("carries a defined body with no 'error' field as cause even on the bodyless-transient path", () => {
    const body = { ok: true };

    expect(classifySlackApiError(500, null, body).cause).toBe(body);
  });

  it("classifies a bodyless HTTP 408 as 'transient'", () => {
    expect(classifySlackApiError(408, null).kind).toBe("transient");
  });

  it("classifies a bodyless, unrecognized HTTP status as 'permanent'", () => {
    expect(classifySlackApiError(400, null).kind).toBe("permanent");
  });

  it("produces the exact 'permanent' error message for a bodyless, unrecognized HTTP status", () => {
    expect(classifySlackApiError(400, null).message).toBe("Slack API request failure (HTTP 400)");
  });

  it("carries a defined body with no 'error' field as cause even on the bodyless-permanent path", () => {
    const body = { ok: true };

    expect(classifySlackApiError(400, null, body).cause).toBe(body);
  });

  it("carries the response body as the error's cause for diagnosability", () => {
    const body = { ok: false, error: "channel_not_found" };

    expect(classifySlackApiError(200, null, body).cause).toBe(body);
  });
});

describe("classifyNetworkError", () => {
  it("classifies any thrown network error as 'transient'", () => {
    const error = classifyNetworkError(new Error("ECONNRESET"));

    expect(error.kind).toBe("transient");
    expect(error.message).toContain("ECONNRESET");
  });

  it("handles a non-Error thrown value", () => {
    const error = classifyNetworkError("socket hang up");

    expect(error.kind).toBe("transient");
    expect(error.message).toContain("socket hang up");
  });

  it("carries the original thrown value as the error's cause for diagnosability", () => {
    const original = new Error("ECONNRESET");

    expect(classifyNetworkError(original).cause).toBe(original);
  });
});
