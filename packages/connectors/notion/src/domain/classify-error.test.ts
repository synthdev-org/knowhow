import { describe, expect, it } from "vitest";

import { classifyHttpError, classifyNetworkError } from "./classify-error.js";

describe("notion error classification", () => {
  it.each([
    [401, "auth"],
    [403, "auth"],
    [404, "permanent"],
    [400, "permanent"],
    [409, "transient"],
    [429, "rate_limited"],
    [500, "transient"],
    [529, "transient"],
  ])("HTTP %i is %s", (status, kind) => {
    expect(classifyHttpError(status, null, "/v1/x").kind).toBe(kind);
  });

  it("carries Retry-After", () => {
    expect(classifyHttpError(429, "12", "/v1/x").retryAfterSeconds).toBe(12);
  });

  it("never copies the underlying error text, which may quote the token", () => {
    const error = classifyNetworkError(new TypeError("bad header Bearer secret"), "/v1/x");
    expect(error.kind).toBe("transient");
    expect(`${error.message} ${String(error.cause)}`).not.toContain("secret");
  });
});
