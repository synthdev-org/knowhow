// Unit tests for logAndCountFailure (code-review finding — extracted from
// OAuthResolver/RegisterOAuthClient's own duplicated fail() helpers).

import { afterEach, describe, expect, it, vi } from "vitest";

import { logAndCountFailure } from "./log-and-count-failure.js";

describe("logAndCountFailure", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs at the given level with the given message and fields", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    logAndCountFailure("error", "identity: oauth resolution failed", { reason: "malformed_token" }, { add: vi.fn() }, {
      reason: "malformed_token",
    });

    expect(errorSpy).toHaveBeenCalledWith("identity: oauth resolution failed", { reason: "malformed_token" });
  });

  it("logs at warn instead of error when given level warn", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    logAndCountFailure("warn", "identity: oauth registration failed", { reason: "conflict" }, { add: vi.fn() }, { reason: "conflict" });

    expect(warnSpy).toHaveBeenCalledWith("identity: oauth registration failed", { reason: "conflict" });
  });

  it("increments the counter with the given attributes", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const add = vi.fn();

    logAndCountFailure("error", "msg", {}, { add }, { outcome: "proof_token_invalid" });

    expect(add).toHaveBeenCalledWith(1, { outcome: "proof_token_invalid" });
  });
});
