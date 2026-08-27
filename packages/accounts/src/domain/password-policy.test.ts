// Unit test for the shared password policy (rule-testing rule 1 — new logic
// requires a unit test in the same change; rule 9 — boundary values live at
// the cheapest layer). The per-use-case suites (register-account,
// accept-invitation, reset-password) prove each flow actually CALLS this;
// this suite pins the policy itself.

import { describe, expect, it } from "vitest";

import { ValidationError } from "./errors.js";
import { MIN_PASSWORD_LENGTH, assertAcceptablePassword } from "./password-policy.js";

describe("assertAcceptablePassword", () => {
  it("rejects an empty password with a ValidationError carrying the field name", () => {
    let thrown: unknown;
    try {
      assertAcceptablePassword("newPassword", "");
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ValidationError);
    expect((thrown as ValidationError).field).toBe("newPassword");
  });

  it("rejects an all-whitespace password even when it is long enough", () => {
    expect(() => assertAcceptablePassword("password", " ".repeat(MIN_PASSWORD_LENGTH))).toThrow(
      ValidationError,
    );
  });

  it("rejects a password one character below the minimum length (boundary)", () => {
    expect(() =>
      assertAcceptablePassword("password", "a".repeat(MIN_PASSWORD_LENGTH - 1)),
    ).toThrow(ValidationError);
  });

  it("accepts a password exactly at the minimum length (boundary)", () => {
    expect(() => assertAcceptablePassword("password", "a".repeat(MIN_PASSWORD_LENGTH))).not.toThrow();
  });

  it("accepts a long password", () => {
    expect(() => assertAcceptablePassword("password", "correct horse battery staple")).not.toThrow();
  });
});
