import { describe, expect, it } from "vitest";

import { classifyHttpError, classifyNetworkError } from "./classify-error.js";

describe("classifyHttpError", () => {
  it("classifies HTTP 401 as 'auth' with the exact authentication-failure message", () => {
    const error = classifyHttpError(401);

    expect(error.kind).toBe("auth");
    expect(error.message).toBe("GitHub API authentication failure (HTTP 401)");
  });

  it("carries the response body as cause on a 401", () => {
    const error = classifyHttpError(401, undefined, '{"message":"Bad credentials"}');

    expect(error.cause).toBe('{"message":"Bad credentials"}');
  });

  it("classifies a bare HTTP 403 with no rate-limit headers as 'auth' with the exact authorization-failure message", () => {
    const error = classifyHttpError(403);

    expect(error.kind).toBe("auth");
    expect(error.message).toBe("GitHub API authorization failure (HTTP 403)");
  });

  it("carries the response body as cause on a bare HTTP 403", () => {
    const error = classifyHttpError(403, undefined, '{"message":"Forbidden"}');

    expect(error.cause).toBe('{"message":"Forbidden"}');
  });

  it("classifies HTTP 403 with X-RateLimit-Remaining: 0 as 'rate_limited' (primary rate limit) with the exact message", () => {
    const nowEpoch = Math.floor(Date.now() / 1000);
    const error = classifyHttpError(403, {
      retryAfter: null,
      rateLimitRemaining: "0",
      rateLimitReset: String(nowEpoch + 42),
    });

    expect(error.kind).toBe("rate_limited");
    expect(error.message).toBe(
      "GitHub API primary rate limit exceeded (HTTP 403, X-RateLimit-Remaining: 0)",
    );
    expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(40);
    expect(error.retryAfterSeconds).toBeLessThanOrEqual(42);
  });

  it("classifies HTTP 403 with a Retry-After header as 'rate_limited' (secondary rate limit) with the exact message", () => {
    const error = classifyHttpError(403, { retryAfter: "20", rateLimitRemaining: null, rateLimitReset: null });

    expect(error.kind).toBe("rate_limited");
    expect(error.message).toBe("GitHub API secondary rate limit exceeded (HTTP 403, Retry-After)");
    expect(error.retryAfterSeconds).toBe(20);
  });

  it("does not treat a non-numeric X-RateLimit-Reset as a valid reset time (falls back to no retryAfterSeconds, not NaN)", () => {
    const error = classifyHttpError(403, {
      retryAfter: null,
      rateLimitRemaining: "0",
      rateLimitReset: "not-a-timestamp",
    });

    expect(error.retryAfterSeconds).toBeUndefined();
  });

  it("never returns a negative retryAfterSeconds when X-RateLimit-Reset is already in the past", () => {
    const error = classifyHttpError(403, {
      retryAfter: null,
      rateLimitRemaining: "0",
      rateLimitReset: String(Math.floor(Date.now() / 1000) - 100),
    });

    expect(error.retryAfterSeconds).toBe(0);
  });

  it("classifies HTTP 429 as 'rate_limited' with the exact message and parses Retry-After into retryAfterSeconds", () => {
    const error = classifyHttpError(429, { retryAfter: "30", rateLimitRemaining: null, rateLimitReset: null });

    expect(error.kind).toBe("rate_limited");
    expect(error.message).toBe("GitHub API rate limit exceeded (HTTP 429)");
    expect(error.retryAfterSeconds).toBe(30);
  });

  it("classifies HTTP 429 with no Retry-After header as 'rate_limited' with no retryAfterSeconds", () => {
    const error = classifyHttpError(429);

    expect(error.kind).toBe("rate_limited");
    expect(error.retryAfterSeconds).toBeUndefined();
  });

  it("classifies HTTP 500 as 'transient' with the status interpolated into the message", () => {
    const error = classifyHttpError(500);

    expect(error.kind).toBe("transient");
    expect(error.message).toBe("GitHub API transient failure (HTTP 500)");
  });

  it("classifies HTTP 503 as 'transient' with the status interpolated into the message", () => {
    const error = classifyHttpError(503);

    expect(error.kind).toBe("transient");
    expect(error.message).toBe("GitHub API transient failure (HTTP 503)");
  });

  it("classifies HTTP 408 (request timeout) as 'transient' with the status interpolated into the message", () => {
    const error = classifyHttpError(408);

    expect(error.kind).toBe("transient");
    expect(error.message).toBe("GitHub API transient failure (HTTP 408)");
  });

  it("carries the response body as cause on a 5xx/408 transient failure", () => {
    const error = classifyHttpError(500, undefined, '{"message":"Internal Server Error"}');

    expect(error.cause).toBe('{"message":"Internal Server Error"}');
  });

  it("classifies an unrecognized HTTP 400 as 'permanent' with the status interpolated into the message", () => {
    const error = classifyHttpError(400);

    expect(error.kind).toBe("permanent");
    expect(error.message).toBe("GitHub API request failure (HTTP 400)");
  });

  it("classifies HTTP 404 (unknown repository) as 'permanent' with the status interpolated into the message", () => {
    const error = classifyHttpError(404);

    expect(error.kind).toBe("permanent");
    expect(error.message).toBe("GitHub API request failure (HTTP 404)");
  });

  it("carries the response body as the error's cause for diagnosability", () => {
    const error = classifyHttpError(400, undefined, '{"message":"Not Found"}');

    expect(error.cause).toBe('{"message":"Not Found"}');
  });
});

describe("classifyNetworkError", () => {
  it("classifies any thrown network error as 'transient' and preserves the original error as cause", () => {
    const original = new Error("ECONNRESET");
    const error = classifyNetworkError(original);

    expect(error.kind).toBe("transient");
    expect(error.message).toBe("GitHub API network error: ECONNRESET");
    expect(error.cause).toBe(original);
  });

  it("handles a non-Error thrown value, preserving it verbatim as cause", () => {
    const error = classifyNetworkError("socket hang up");

    expect(error.kind).toBe("transient");
    expect(error.message).toBe("GitHub API network error: socket hang up");
    expect(error.cause).toBe("socket hang up");
  });
});
