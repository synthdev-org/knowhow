import { describe, expect, it } from "vitest";

import { AccountsAuthError } from "./accounts-auth-error.js";

describe("AccountsAuthError.httpStatus", () => {
  it("maps missing to 401", () => {
    expect(new AccountsAuthError("missing").httpStatus).toBe(401);
  });

  it("maps unauthenticated to 401", () => {
    expect(new AccountsAuthError("unauthenticated").httpStatus).toBe(401);
  });

  it("carries the reason and a descriptive message", () => {
    const error = new AccountsAuthError("unauthenticated");
    expect(error.reason).toBe("unauthenticated");
    expect(error.name).toBe("AccountsAuthError");
    expect(error.message).toContain("unauthenticated");
  });
});
