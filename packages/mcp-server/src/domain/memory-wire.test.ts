import { describe, expect, it } from "vitest";

import { denied, memoryFailureToToolError, type MemoryFailure } from "./memory-wire.js";

describe("memoryFailureToToolError", () => {
  it("maps not_found to NOT_FOUND", () => {
    const error = memoryFailureToToolError({ kind: "not_found" });

    expect(error.code).toBe("NOT_FOUND");
  });

  it.each([
    ["pending", /still being indexed/],
    ["rate_limited", /slow down/],
    ["unavailable", /unavailable/],
  ] as const)("maps %s to a retryable error carrying retry_after_s", (kind, message) => {
    const error = memoryFailureToToolError({ kind, retryAfterS: 7 });

    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toMatch(message);
    expect(error.details).toEqual({ code: kind, retry_after_s: 7 });
  });

  it("asks for confirm on confirm_required", () => {
    const error = memoryFailureToToolError({ kind: "confirm_required" });

    expect(error.details).toEqual({ code: "confirm_required", field: "confirm" });
  });

  it("carries retry_after_s on inbox_backlog", () => {
    const error = memoryFailureToToolError({ kind: "inbox_backlog", retryAfterS: 30 });

    expect(error.details).toEqual({ code: "inbox_backlog", retry_after_s: 30 });
  });

  it("uses the limit code and lists forget candidates on limit_reached", () => {
    const error = memoryFailureToToolError({ kind: "limit_reached", code: "author_cap", forgetCandidates: ["a", "b"] });

    expect(error.details).toEqual({ code: "author_cap", forget_candidates: ["a", "b"] });
  });

  it("names the field and pattern but never echoes text on possible_secret", () => {
    const error = memoryFailureToToolError({ kind: "possible_secret", field: "body", pattern: "aws-key" });

    expect(error.details).toEqual({ code: "possible_secret", field: "body", pattern: "aws-key" });
    expect(error.message).toContain("body");
    expect(error.message).toContain("aws-key");
  });

  it("names only the field on disputed_not_found, not the ref", () => {
    const error = memoryFailureToToolError({ kind: "disputed_not_found", field: "disputes", ref: "secret-ref" });

    expect(error.details).toEqual({ code: "disputed_not_found", field: "disputes" });
    expect(error.message).not.toContain("secret-ref");
  });

  it("names the field on unknown_field", () => {
    const error = memoryFailureToToolError({ kind: "unknown_field", field: "owner" });

    expect(error.details).toEqual({ code: "unknown_field", field: "owner" });
    expect(error.message).toContain("owner");
  });

  it.each(["validation", "too_large"] as const)("passes the %s message and field through", (kind) => {
    const failure: MemoryFailure = { kind, field: "title", message: "title is too long" };

    const error = memoryFailureToToolError(failure);

    expect(error.message).toBe("title is too long");
    expect(error.details).toEqual({ code: kind, field: "title" });
  });
});

describe("denied", () => {
  it.each([
    ["no_capability", /read-only/],
    ["not_configured", /not configured/],
    ["no_member", /member credential/],
    ["not_owner", /member credential/],
  ] as const)("explains %s", (reason, message) => {
    const error = denied(reason);

    expect(error.code).toBe("CAPABILITY_REQUIRED");
    expect(error.message).toMatch(message);
    expect(error.details).toEqual({ denied_reason: reason });
  });
});
