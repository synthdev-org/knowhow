// Unit test for the shared describeApiError helper (rule-testing rule 1).
// File is `.test.tsx` (not `.test.ts`) so packages/admin's own vitest config
// (`include: ["src/**/*.test.tsx"]`) picks it up, even though this file has
// no JSX.

import { describe, expect, it } from "vitest";

import { ApiHttpError, ApiNetworkError } from "../api/client.js";
import { describeApiError } from "./describe-api-error.js";

describe("describeApiError", () => {
  it("maps 401/403/429/503 to fixed copy", () => {
    expect(describeApiError(new ApiHttpError(401, undefined))).toBe("Your session has expired. Log in again.");
    expect(describeApiError(new ApiHttpError(403, undefined))).toBe("You don't have permission to do that.");
    expect(describeApiError(new ApiHttpError(429, undefined))).toBe("Too many attempts. Wait a moment and try again.");
    expect(describeApiError(new ApiHttpError(503, undefined))).toBe("The server is temporarily unavailable. Try again shortly.");
  });

  it("falls back to the body's error code, or a generic status message, for any other HTTP status", () => {
    expect(describeApiError(new ApiHttpError(400, { error: "invalid_field" }))).toBe("invalid_field");
    expect(describeApiError(new ApiHttpError(500, undefined))).toBe("Request failed (500).");
  });

  it("maps a network error to fixed copy", () => {
    expect(describeApiError(new ApiNetworkError(new Error("boom")))).toBe("Network error. Check your connection and try again.");
  });

  it("falls back to a generic message for anything else", () => {
    expect(describeApiError(new Error("some other error"))).toBe("Something went wrong. Try again.");
  });

  it("lets describeStatus override a status code's copy, falling through to the default for status codes it declines", () => {
    const describeStatus = (status: number, body: { error?: string } | undefined) =>
      status === 409 ? (body?.error === "last_admin" ? "custom last-admin copy" : "custom conflict copy") : undefined;

    expect(describeApiError(new ApiHttpError(409, { error: "last_admin" }), { describeStatus })).toBe("custom last-admin copy");
    expect(describeApiError(new ApiHttpError(409, { error: "stale" }), { describeStatus })).toBe("custom conflict copy");
    // 401 isn't handled by this screen's describeStatus — falls through to
    // the shared default rather than being swallowed.
    expect(describeApiError(new ApiHttpError(401, undefined), { describeStatus })).toBe("Your session has expired. Log in again.");
  });
});
