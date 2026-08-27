import { describe, expect, it } from "vitest";

import { WikiAuthError } from "./wiki-auth-error.js";

describe("WikiAuthError.httpStatus", () => {
  it("maps unauthenticated to 401", () => {
    expect(new WikiAuthError("unauthenticated").httpStatus).toBe(401);
  });

  it("maps tenant_unusable to 403", () => {
    expect(new WikiAuthError("tenant_unusable").httpStatus).toBe(403);
  });

  it("maps go_live_pending to 403", () => {
    expect(new WikiAuthError("go_live_pending").httpStatus).toBe(403);
  });
});
