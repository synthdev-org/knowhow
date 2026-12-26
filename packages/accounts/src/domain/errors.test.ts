// Unit tests for accounts/'s typed domain errors (rule-testing rule 1).
// These classes are exercised indirectly via app/'s use-case tests
// (instanceof checks only), but never against their exact `.message`/`.name`
// content directly — so a StringLiteral mutant collapsing a message
// template or a `.name` assignment to `""` survives everywhere else. This
// suite is the one place each error's actual message/name content is
// pinned.

import { describe, expect, it } from "vitest";

import {
  AlreadyRegisteredError,
  EmailAlreadyInUseError,
  ForbiddenError,
  LastAdminError,
  ValidationError,
} from "./errors.js";

describe("AlreadyRegisteredError", () => {
  it("carries the caller-supplied company key — never the established tenant's id — in its message, and a fixed name", () => {
    const error = new AlreadyRegisteredError("acme");

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Company key "acme" is already registered');
    expect(error.name).toBe("AlreadyRegisteredError");
  });
});

describe("EmailAlreadyInUseError", () => {
  it("carries the email in its message and a fixed name", () => {
    const error = new EmailAlreadyInUseError("someone@acme.test");

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      "Email someone@acme.test is already registered under a different tenant",
    );
    expect(error.name).toBe("EmailAlreadyInUseError");
  });
});

describe("ValidationError", () => {
  it("carries the field in its message, exposes it as a readonly field, and a fixed name", () => {
    const error = new ValidationError("adminPassword", "must be at least 8 characters");

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("Invalid adminPassword: must be at least 8 characters");
    expect(error.name).toBe("ValidationError");
    expect(error.field).toBe("adminPassword");
  });
});

describe("ForbiddenError", () => {
  it("carries the action/subject in its message, exposes them as readonly fields, and a fixed name", () => {
    const error = new ForbiddenError("invite", "Member");

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Forbidden: cannot "invite" on "Member"');
    expect(error.name).toBe("ForbiddenError");
    expect(error.action).toBe("invite");
    expect(error.subject).toBe("Member");
  });
});

describe("LastAdminError", () => {
  it("carries the tenant id in its message and a fixed name", () => {
    const error = new LastAdminError("tenant-456");

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("Tenant tenant-456 has only one admin — cannot demote or remove them");
    expect(error.name).toBe("LastAdminError");
  });
});

