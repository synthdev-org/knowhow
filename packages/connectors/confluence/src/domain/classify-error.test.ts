import { describe, expect, it } from "vitest";

import { classifyHttpError, classifyNetworkError } from "./classify-error.js";

describe("classifyHttpError", () => {
  it("classifies HTTP 401 as 'auth'", () => {
    expect(classifyHttpError(401, null).kind).toBe("auth");
  });

  it("classifies HTTP 403 as 'auth'", () => {
    expect(classifyHttpError(403, null).kind).toBe("auth");
  });

  it("produces the exact auth failure message including the status code", () => {
    expect(classifyHttpError(401, null).message).toBe("Confluence API authentication/authorization failure (HTTP 401)");
    expect(classifyHttpError(403, null).message).toBe("Confluence API authentication/authorization failure (HTTP 403)");
  });

  it("carries the response body as the auth error's cause", () => {
    const error = classifyHttpError(401, null, '{"message":"invalid token"}');

    expect(error.cause).toBe('{"message":"invalid token"}');
  });

  it("classifies HTTP 429 as 'rate_limited' and parses Retry-After into retryAfterSeconds", () => {
    const error = classifyHttpError(429, "30");

    expect(error.kind).toBe("rate_limited");
    expect(error.retryAfterSeconds).toBe(30);
  });

  it("produces the exact rate-limited message", () => {
    expect(classifyHttpError(429, null).message).toBe("Confluence API rate limit exceeded (HTTP 429)");
  });

  it("classifies HTTP 429 with no Retry-After header as 'rate_limited' with no retryAfterSeconds", () => {
    const error = classifyHttpError(429, null);

    expect(error.kind).toBe("rate_limited");
    expect(error.retryAfterSeconds).toBeUndefined();
  });

  it("classifies HTTP 429 with a non-numeric Retry-After header as 'rate_limited' with no retryAfterSeconds", () => {
    const error = classifyHttpError(429, "not-a-number");

    expect(error.kind).toBe("rate_limited");
    expect(error.retryAfterSeconds).toBeUndefined();
  });

  it("classifies HTTP 500 as 'transient'", () => {
    expect(classifyHttpError(500, null).kind).toBe("transient");
  });

  it("classifies HTTP 503 as 'transient'", () => {
    expect(classifyHttpError(503, null).kind).toBe("transient");
  });

  it("classifies HTTP 408 (request timeout) as 'transient'", () => {
    expect(classifyHttpError(408, null).kind).toBe("transient");
  });

  it("classifies HTTP 425 (too early) as 'transient'", () => {
    expect(classifyHttpError(425, null).kind).toBe("transient");
  });

  it("produces the exact transient failure message including the status code", () => {
    expect(classifyHttpError(500, null).message).toBe("Confluence API transient failure (HTTP 500)");
    expect(classifyHttpError(408, null).message).toBe("Confluence API transient failure (HTTP 408)");
  });

  it("carries the response body as the transient error's cause", () => {
    const error = classifyHttpError(503, null, "upstream unavailable");

    expect(error.cause).toBe("upstream unavailable");
  });

  it("classifies an unrecognized HTTP 400 as 'permanent'", () => {
    expect(classifyHttpError(400, null).kind).toBe("permanent");
  });

  it("classifies HTTP 404 (unknown space) as 'permanent'", () => {
    expect(classifyHttpError(404, null).kind).toBe("permanent");
  });

  it("produces the exact permanent failure message including the status code", () => {
    expect(classifyHttpError(400, null).message).toBe("Confluence API request failure (HTTP 400)");
    expect(classifyHttpError(404, null).message).toBe("Confluence API request failure (HTTP 404)");
  });

  it("carries the response body as the error's cause for diagnosability", () => {
    const error = classifyHttpError(400, null, '{"message":"bad cql"}');

    expect(error.cause).toBe('{"message":"bad cql"}');
  });
});

describe("classifyNetworkError", () => {
  it("classifies any thrown network error as 'transient'", () => {
    const error = classifyNetworkError(new Error("ECONNRESET"));

    expect(error.kind).toBe("transient");
    expect(error.message).toContain("ECONNRESET");
  });

  it("drops URL userinfo from the message", () => {
    const error = classifyNetworkError(new TypeError("Request cannot be constructed from a URL that includes credentials: https://user:pw@host/x"));

    expect(error.message).not.toContain("pw");
    expect(error.message).toContain("https://host/x");
  });

  it("handles a non-Error thrown value", () => {
    const error = classifyNetworkError("socket hang up");

    expect(error.kind).toBe("transient");
    expect(error.message).toContain("socket hang up");
  });

  it("carries the original thrown value as the error's cause", () => {
    const original = new Error("ECONNRESET");

    const error = classifyNetworkError(original);

    expect(error.cause).toBe(original);
  });

  it("carries a non-Error thrown value as the error's cause", () => {
    const error = classifyNetworkError("socket hang up");

    expect(error.cause).toBe("socket hang up");
  });
});
