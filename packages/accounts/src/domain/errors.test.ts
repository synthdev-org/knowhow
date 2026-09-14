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
  OidcConfigAlreadyExistsError,
  OidcConfigNotFoundError,
  OidcDiscoveryError,
  SsoEnforcementNotAllowedError,
  ValidationError,
  isOidcDiscoveryFailureReason,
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

describe("OidcConfigAlreadyExistsError", () => {
  it("carries the tenant id in its message, exposes it as a readonly field, and a fixed name", () => {
    const error = new OidcConfigAlreadyExistsError("tenant-1");

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      "Tenant tenant-1 already has an OIDC configuration — update the existing one instead of creating a new one",
    );
    expect(error.name).toBe("OidcConfigAlreadyExistsError");
    expect(error.tenantId).toBe("tenant-1");
  });
});

describe("OidcConfigNotFoundError", () => {
  it("carries the tenant id in its message, exposes it as a readonly field, and a fixed name", () => {
    const error = new OidcConfigNotFoundError("tenant-2");

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("Tenant tenant-2 has no OIDC configuration to update or disable");
    expect(error.name).toBe("OidcConfigNotFoundError");
    expect(error.tenantId).toBe("tenant-2");
  });
});

describe("OidcDiscoveryError", () => {
  it("carries the issuer and reason in its message, exposes them as readonly fields, and a fixed name", () => {
    const error = new OidcDiscoveryError("https://idp.example.com", "unreachable");

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('OIDC discovery failed for issuer "https://idp.example.com": unreachable');
    expect(error.name).toBe("OidcDiscoveryError");
    expect(error.issuer).toBe("https://idp.example.com");
    expect(error.reason).toBe("unreachable");
  });
});

describe("isOidcDiscoveryFailureReason", () => {
  it.each(["disallowed_host", "unreachable", "invalid_response", "endpoint_mismatch"] as const)(
    "accepts %s as a valid reason",
    (reason) => {
      expect(isOidcDiscoveryFailureReason(reason)).toBe(true);
    },
  );

  it("rejects a string outside the union — a real SsoProvider setting detail to an unrecognized reason", () => {
    expect(isOidcDiscoveryFailureReason("some_future_reason_this_type_hasnt_been_amended_for")).toBe(false);
  });

  it("rejects undefined", () => {
    expect(isOidcDiscoveryFailureReason(undefined)).toBe(false);
  });
});

describe("SsoEnforcementNotAllowedError", () => {
  it("carries the tenant id in its message, exposes it as a readonly field, and a fixed name", () => {
    const error = new SsoEnforcementNotAllowedError("tenant-3");

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      "Tenant tenant-3 cannot enable ssoEnforced — no OIDC login has succeeded for this tenant yet",
    );
    expect(error.name).toBe("SsoEnforcementNotAllowedError");
    expect(error.tenantId).toBe("tenant-3");
  });
});
