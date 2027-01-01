// Unit coverage for contract.ts's zod request schemas — the gap this file
// fills: contract.ts previously had no dedicated test of its own, only
// partial/indirect exercise via auth-handlers.test.ts / member-handlers.test.ts
// / api-key-handlers.test.ts, which test the handlers wrapping these schemas
// rather than the schemas' own boundary behavior across every field.
//
// Scope: every exported zod schema in contract.ts. Plain `interface`s
// (RegisterResponse, MemberDto, ErrorResponse, etc.) carry no runtime
// validation and are intentionally out of scope here.
import { describe, expect, it } from "vitest";

import {
  acceptInvitationRequestSchema,
  auditEventsQuerySchema,
  auditSiemRequestSchema,
  addProjectSourceRequestSchema,
  changeRoleRequestSchema,
  createWebhookContainerRequestSchema,
  hasSpaceOrControl,
  inviteMemberRequestSchema,
  issueAgentKeyRequestSchema,
  issueApiKeyRequestSchema,
  loginRequestSchema,
  passwordResetConfirmBodySchema,
  passwordResetRequestBodySchema,
  registerRequestSchema,
  ssoConfigRequestSchema,
  updateWebhookContainerRequestSchema,
} from "./contract.js";

describe("registerRequestSchema", () => {
  const valid = {
    companyKey: "acme",
    companyName: "Acme Inc",
    adminEmail: "admin@acme.test",
    adminPassword: "hunter2",
  };

  it("parses valid input with the expected shape", () => {
    const result = registerRequestSchema.safeParse(valid);
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual(valid);
  });

  it.each(["companyKey", "companyName", "adminEmail", "adminPassword"] as const)(
    "rejects an empty-string %s",
    (field) => {
      const result = registerRequestSchema.safeParse({ ...valid, [field]: "" });
      expect(result.success).toBe(false);
    },
  );

  it.each(["companyKey", "companyName", "adminEmail", "adminPassword"] as const)(
    "rejects a missing %s",
    (field) => {
      const { [field]: _omit, ...rest } = valid;
      const result = registerRequestSchema.safeParse(rest);
      expect(result.success).toBe(false);
    },
  );

  it("rejects a wrong-typed field", () => {
    const result = registerRequestSchema.safeParse({ ...valid, adminPassword: 12345 });
    expect(result.success).toBe(false);
  });

  it("strips unexpected extra fields rather than failing or passing them through", () => {
    const parsed = registerRequestSchema.parse({ ...valid, extra: "unexpected" });
    expect(parsed).toEqual(valid);
    expect(parsed).not.toHaveProperty("extra");
  });
});

describe("loginRequestSchema", () => {
  const valid = { email: "user@acme.test", password: "hunter2" };

  it("parses valid input with the expected shape", () => {
    const result = loginRequestSchema.safeParse(valid);
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual(valid);
  });

  it("rejects an empty-string email", () => {
    expect(loginRequestSchema.safeParse({ ...valid, email: "" }).success).toBe(false);
  });

  it("rejects an empty-string password", () => {
    expect(loginRequestSchema.safeParse({ ...valid, password: "" }).success).toBe(false);
  });

  it("rejects a missing email", () => {
    expect(loginRequestSchema.safeParse({ password: valid.password }).success).toBe(false);
  });

  it("rejects a missing password", () => {
    expect(loginRequestSchema.safeParse({ email: valid.email }).success).toBe(false);
  });

  it("rejects a wrong-typed password", () => {
    expect(loginRequestSchema.safeParse({ ...valid, password: 123 }).success).toBe(false);
  });

  it("strips unexpected extra fields", () => {
    const parsed = loginRequestSchema.parse({ ...valid, extra: "unexpected" });
    expect(parsed).toEqual(valid);
    expect(parsed).not.toHaveProperty("extra");
  });
});

describe("acceptInvitationRequestSchema", () => {
  const valid = { token: "abc123", password: "hunter2" };

  it("parses valid input with the expected shape", () => {
    const result = acceptInvitationRequestSchema.safeParse(valid);
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual(valid);
  });

  it("rejects an empty-string token", () => {
    expect(acceptInvitationRequestSchema.safeParse({ ...valid, token: "" }).success).toBe(false);
  });

  it("rejects an empty-string password", () => {
    expect(acceptInvitationRequestSchema.safeParse({ ...valid, password: "" }).success).toBe(false);
  });

  it("rejects a missing token", () => {
    expect(acceptInvitationRequestSchema.safeParse({ password: valid.password }).success).toBe(false);
  });

  it("rejects a missing password", () => {
    expect(acceptInvitationRequestSchema.safeParse({ token: valid.token }).success).toBe(false);
  });

  it("strips unexpected extra fields", () => {
    const parsed = acceptInvitationRequestSchema.parse({ ...valid, extra: "unexpected" });
    expect(parsed).toEqual(valid);
    expect(parsed).not.toHaveProperty("extra");
  });
});

describe("passwordResetRequestBodySchema", () => {
  it("parses valid input with the expected shape", () => {
    const result = passwordResetRequestBodySchema.safeParse({ email: "user@acme.test" });
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual({ email: "user@acme.test" });
  });

  it("rejects an empty-string email", () => {
    expect(passwordResetRequestBodySchema.safeParse({ email: "" }).success).toBe(false);
  });

  it("rejects a missing email", () => {
    expect(passwordResetRequestBodySchema.safeParse({}).success).toBe(false);
  });

  it("rejects a wrong-typed email", () => {
    expect(passwordResetRequestBodySchema.safeParse({ email: 42 }).success).toBe(false);
  });

  it("strips unexpected extra fields", () => {
    const parsed = passwordResetRequestBodySchema.parse({ email: "user@acme.test", extra: "unexpected" });
    expect(parsed).toEqual({ email: "user@acme.test" });
    expect(parsed).not.toHaveProperty("extra");
  });
});

describe("passwordResetConfirmBodySchema", () => {
  const valid = { token: "abc123", newPassword: "newHunter2" };

  it("parses valid input with the expected shape", () => {
    const result = passwordResetConfirmBodySchema.safeParse(valid);
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual(valid);
  });

  it("rejects an empty-string token", () => {
    expect(passwordResetConfirmBodySchema.safeParse({ ...valid, token: "" }).success).toBe(false);
  });

  it("rejects an empty-string newPassword", () => {
    expect(passwordResetConfirmBodySchema.safeParse({ ...valid, newPassword: "" }).success).toBe(false);
  });

  it("rejects a missing token", () => {
    expect(passwordResetConfirmBodySchema.safeParse({ newPassword: valid.newPassword }).success).toBe(false);
  });

  it("rejects a missing newPassword", () => {
    expect(passwordResetConfirmBodySchema.safeParse({ token: valid.token }).success).toBe(false);
  });

  it("strips unexpected extra fields", () => {
    const parsed = passwordResetConfirmBodySchema.parse({ ...valid, extra: "unexpected" });
    expect(parsed).toEqual(valid);
    expect(parsed).not.toHaveProperty("extra");
  });
});

describe("inviteMemberRequestSchema", () => {
  const valid = { email: "invitee@acme.test", role: "member" as const };

  it("parses valid input with the expected shape", () => {
    const result = inviteMemberRequestSchema.safeParse(valid);
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual(valid);
  });

  it("accepts the 'admin' role", () => {
    expect(inviteMemberRequestSchema.safeParse({ ...valid, role: "admin" }).success).toBe(true);
  });

  it("rejects an empty-string email", () => {
    expect(inviteMemberRequestSchema.safeParse({ ...valid, email: "" }).success).toBe(false);
  });

  it("rejects a missing email", () => {
    expect(inviteMemberRequestSchema.safeParse({ role: valid.role }).success).toBe(false);
  });

  it("rejects a missing role", () => {
    expect(inviteMemberRequestSchema.safeParse({ email: valid.email }).success).toBe(false);
  });

  it("rejects a role outside the enum", () => {
    expect(inviteMemberRequestSchema.safeParse({ ...valid, role: "owner" }).success).toBe(false);
  });

  it("strips unexpected extra fields", () => {
    const parsed = inviteMemberRequestSchema.parse({ ...valid, extra: "unexpected" });
    expect(parsed).toEqual(valid);
    expect(parsed).not.toHaveProperty("extra");
  });
});

describe("changeRoleRequestSchema", () => {
  it("parses valid input with the expected shape", () => {
    const result = changeRoleRequestSchema.safeParse({ role: "admin" });
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual({ role: "admin" });
  });

  it("accepts the 'member' role", () => {
    expect(changeRoleRequestSchema.safeParse({ role: "member" }).success).toBe(true);
  });

  it("rejects a missing role", () => {
    expect(changeRoleRequestSchema.safeParse({}).success).toBe(false);
  });

  it("rejects a role outside the enum", () => {
    expect(changeRoleRequestSchema.safeParse({ role: "superadmin" }).success).toBe(false);
  });

  it("rejects an empty-string role", () => {
    expect(changeRoleRequestSchema.safeParse({ role: "" }).success).toBe(false);
  });

  it("strips unexpected extra fields", () => {
    const parsed = changeRoleRequestSchema.parse({ role: "admin", extra: "unexpected" });
    expect(parsed).toEqual({ role: "admin" });
    expect(parsed).not.toHaveProperty("extra");
  });
});

describe("issueApiKeyRequestSchema", () => {
  const valid = { accessLevel: "internal" as const, subject: "svc-search" };

  it("accepts optional defaultScopes and rejects an empty, oversized or malformed set", () => {
    expect(issueApiKeyRequestSchema.safeParse({ ...valid, defaultScopes: ["project:a"] }).success).toBe(true);
    expect(issueApiKeyRequestSchema.safeParse({ ...valid, defaultScopes: [] }).success).toBe(false);
    expect(issueApiKeyRequestSchema.safeParse({ ...valid, defaultScopes: Array.from({ length: 21 }, (_, i) => `p${i}`) }).success).toBe(false);
    expect(issueApiKeyRequestSchema.safeParse({ ...valid, defaultScopes: ["a\nb"] }).success).toBe(false);
    expect(issueApiKeyRequestSchema.safeParse({ ...valid, defaultScopes: [1] }).success).toBe(false);
  });

  it("member self-issue routes (agent keys) never carry a defaultScopes field", () => {
    expect(issueAgentKeyRequestSchema.parse({ displayName: "x", defaultScopes: ["project:a"] })).toEqual({ displayName: "x", memoryWrite: false });
  });

  it("parses valid input with the expected shape", () => {
    const result = issueApiKeyRequestSchema.safeParse(valid);
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual(valid);
  });

  it.each(["public", "internal", "restricted", "confidential"] as const)(
    "accepts the '%s' access level",
    (accessLevel) => {
      expect(issueApiKeyRequestSchema.safeParse({ ...valid, accessLevel }).success).toBe(true);
    },
  );

  it("rejects an access level outside the enum", () => {
    expect(issueApiKeyRequestSchema.safeParse({ ...valid, accessLevel: "top-secret" }).success).toBe(false);
  });

  it("rejects an empty-string subject", () => {
    expect(issueApiKeyRequestSchema.safeParse({ ...valid, subject: "" }).success).toBe(false);
  });

  it("rejects a missing accessLevel", () => {
    expect(issueApiKeyRequestSchema.safeParse({ subject: valid.subject }).success).toBe(false);
  });

  it("rejects a missing subject", () => {
    expect(issueApiKeyRequestSchema.safeParse({ accessLevel: valid.accessLevel }).success).toBe(false);
  });

  it("strips unexpected extra fields", () => {
    const parsed = issueApiKeyRequestSchema.parse({ ...valid, extra: "unexpected" });
    expect(parsed).toEqual(valid);
    expect(parsed).not.toHaveProperty("extra");
  });
});

// webhookFieldMappingSchema is not exported directly (contract.ts's module
// header comment: consumers only ever see it embedded in a container
// request), so its boundary is exercised here through the two schemas that
// embed it verbatim.
const validFieldMapping = { sourceId: "id-path", content: "content-path" };

describe("createWebhookContainerRequestSchema", () => {
  const valid = {
    name: "My Container",
    fieldMapping: validFieldMapping,
    format: "markdown" as const,
    scopes: ["scope-a"],
  };

  it("parses valid input with the expected shape", () => {
    const result = createWebhookContainerRequestSchema.safeParse(valid);
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual(valid);
  });

  it.each(["markdown", "plaintext", "html"] as const)("accepts the '%s' format", (format) => {
    expect(createWebhookContainerRequestSchema.safeParse({ ...valid, format }).success).toBe(true);
  });

  it("rejects a format outside the enum", () => {
    expect(createWebhookContainerRequestSchema.safeParse({ ...valid, format: "pdf" }).success).toBe(false);
  });

  it.each(["public", "internal", "restricted", "confidential"] as const)(
    "accepts the '%s' sensitivity when provided",
    (sensitivity) => {
      expect(createWebhookContainerRequestSchema.safeParse({ ...valid, sensitivity }).success).toBe(true);
    },
  );

  it("rejects a sensitivity outside the enum", () => {
    expect(createWebhookContainerRequestSchema.safeParse({ ...valid, sensitivity: "top-secret" }).success).toBe(
      false,
    );
  });

  it("omits sensitivity and trustTier without error since both are optional", () => {
    expect(createWebhookContainerRequestSchema.safeParse(valid).success).toBe(true);
  });

  it.each(["title", "sourceUrl", "assertedAt", "eventTypePath"] as const)(
    "accepts a multi-character %s in fieldMapping",
    (field) => {
      const result = createWebhookContainerRequestSchema.safeParse({
        ...valid,
        fieldMapping: { ...validFieldMapping, [field]: "ab" },
      });
      expect(result.success).toBe(true);
    },
  );

  it.each(["title", "sourceUrl", "assertedAt", "eventTypePath"] as const)(
    "rejects an empty-string %s in fieldMapping",
    (field) => {
      const result = createWebhookContainerRequestSchema.safeParse({
        ...valid,
        fieldMapping: { ...validFieldMapping, [field]: "" },
      });
      expect(result.success).toBe(false);
    },
  );

  it("rejects an empty-string sourceId in fieldMapping", () => {
    const result = createWebhookContainerRequestSchema.safeParse({
      ...valid,
      fieldMapping: { ...validFieldMapping, sourceId: "" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects an empty-string content in fieldMapping", () => {
    const result = createWebhookContainerRequestSchema.safeParse({
      ...valid,
      fieldMapping: { ...validFieldMapping, content: "" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects a missing name", () => {
    const { name: _omit, ...rest } = valid;
    expect(createWebhookContainerRequestSchema.safeParse(rest).success).toBe(false);
  });

  // plan-webhook-completion.md Phase 2 — HMAC signing fields.
  describe("signing fields", () => {
    it("accepts a well-formed signingSecret/signingHeaderName/signingToleranceSeconds", () => {
      const result = createWebhookContainerRequestSchema.safeParse({
        ...valid,
        signingSecret: "sixteen-character-secret",
        signingHeaderName: "x-webhook-signature",
        signingToleranceSeconds: 60,
      });
      expect(result.success).toBe(true);
    });

    it("omits every signing field without error since all three are optional", () => {
      expect(createWebhookContainerRequestSchema.safeParse(valid).success).toBe(true);
    });

    it("rejects a signingSecret shorter than 16 characters", () => {
      const result = createWebhookContainerRequestSchema.safeParse({ ...valid, signingSecret: "too-short" });
      expect(result.success).toBe(false);
    });

    it("rejects an empty-string signingHeaderName", () => {
      const result = createWebhookContainerRequestSchema.safeParse({ ...valid, signingHeaderName: "" });
      expect(result.success).toBe(false);
    });

    it("rejects a non-positive signingToleranceSeconds", () => {
      const result = createWebhookContainerRequestSchema.safeParse({ ...valid, signingToleranceSeconds: 0 });
      expect(result.success).toBe(false);
    });

    it("rejects a non-integer signingToleranceSeconds", () => {
      const result = createWebhookContainerRequestSchema.safeParse({ ...valid, signingToleranceSeconds: 1.5 });
      expect(result.success).toBe(false);
    });
  });

  // plan-webhook-completion.md Phase 4 — manifest reconciliation opt-in.
  describe("fullSyncEnabled", () => {
    it("accepts fullSyncEnabled: true", () => {
      expect(createWebhookContainerRequestSchema.safeParse({ ...valid, fullSyncEnabled: true }).success).toBe(true);
    });

    it("omits fullSyncEnabled without error since it is optional", () => {
      expect(createWebhookContainerRequestSchema.safeParse(valid).success).toBe(true);
    });

    it("rejects a non-boolean fullSyncEnabled", () => {
      expect(createWebhookContainerRequestSchema.safeParse({ ...valid, fullSyncEnabled: "yes" }).success).toBe(false);
    });
  });
});

describe("updateWebhookContainerRequestSchema", () => {
  const valid = {
    name: "My Container",
    fieldMapping: validFieldMapping,
    format: "markdown" as const,
    scopes: ["scope-a"],
    trustTier: 3 as const,
    sensitivity: "internal" as const,
  };

  it("parses valid input with the expected shape", () => {
    const result = updateWebhookContainerRequestSchema.safeParse(valid);
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual(valid);
  });

  it.each(["markdown", "plaintext", "html"] as const)("accepts the '%s' format", (format) => {
    expect(updateWebhookContainerRequestSchema.safeParse({ ...valid, format }).success).toBe(true);
  });

  it.each([1, 2, 3] as const)("accepts trustTier %s", (trustTier) => {
    expect(updateWebhookContainerRequestSchema.safeParse({ ...valid, trustTier }).success).toBe(true);
  });

  it.each(["public", "internal", "restricted", "confidential"] as const)(
    "accepts the '%s' sensitivity",
    (sensitivity) => {
      expect(updateWebhookContainerRequestSchema.safeParse({ ...valid, sensitivity }).success).toBe(true);
    },
  );

  it("rejects a missing sensitivity — unlike create, update requires a full replacement", () => {
    const { sensitivity: _omit, ...rest } = valid;
    expect(updateWebhookContainerRequestSchema.safeParse(rest).success).toBe(false);
  });

  it("rejects a missing trustTier — unlike create, update requires a full replacement", () => {
    const { trustTier: _omit, ...rest } = valid;
    expect(updateWebhookContainerRequestSchema.safeParse(rest).success).toBe(false);
  });

  // plan-webhook-completion.md Phase 4 — manifest reconciliation opt-in +
  // the clearSigningSecret escape hatch.
  describe("fullSyncEnabled / clearSigningSecret", () => {
    it("accepts fullSyncEnabled: true", () => {
      expect(updateWebhookContainerRequestSchema.safeParse({ ...valid, fullSyncEnabled: true }).success).toBe(true);
    });

    it("omits fullSyncEnabled without error since it is optional", () => {
      expect(updateWebhookContainerRequestSchema.safeParse(valid).success).toBe(true);
    });

    it("accepts clearSigningSecret: true", () => {
      expect(updateWebhookContainerRequestSchema.safeParse({ ...valid, clearSigningSecret: true }).success).toBe(true);
    });

    it("omits clearSigningSecret without error since it is optional", () => {
      expect(updateWebhookContainerRequestSchema.safeParse(valid).success).toBe(true);
    });

    it("rejects a non-boolean clearSigningSecret", () => {
      expect(updateWebhookContainerRequestSchema.safeParse({ ...valid, clearSigningSecret: "yes" }).success).toBe(false);
    });
  });
});

describe("addProjectSourceRequestSchema config size cap", () => {
  const body = (config: Record<string, unknown>) => ({ source: "slack", config, scopes: [], trustTier: 2, sensitivity: "internal" });
  it("accepts a normal credentialed config", () => {
    expect(addProjectSourceRequestSchema.safeParse(body({ channelId: "C0123456789", token: "xoxb-1" })).success).toBe(true);
  });
  it("rejects an oversized string value", () => {
    expect(addProjectSourceRequestSchema.safeParse(body({ token: "x".repeat(2001) })).success).toBe(false);
  });
});

describe("issueAgentKeyRequestSchema", () => {
  it("accepts an empty body and an optional display name, and drops unknown fields", () => {
    expect(issueAgentKeyRequestSchema.safeParse({}).success).toBe(true);
    expect(issueAgentKeyRequestSchema.parse({ displayName: "Ada", userId: "x" })).toEqual({ displayName: "Ada", memoryWrite: false });
  });

  it("defaults memoryWrite to false, honours true, rejects non-boolean", () => {
    expect(issueAgentKeyRequestSchema.parse({}).memoryWrite).toBe(false);
    expect(issueAgentKeyRequestSchema.parse({ memoryWrite: true }).memoryWrite).toBe(true);
    expect(issueAgentKeyRequestSchema.safeParse({ memoryWrite: "yes" }).success).toBe(false);
  });

  it("rejects a non-string or oversized display name", () => {
    expect(issueAgentKeyRequestSchema.safeParse({ displayName: 5 }).success).toBe(false);
    expect(issueAgentKeyRequestSchema.safeParse({ displayName: "x".repeat(401) }).success).toBe(false);
  });
});

describe("ssoConfigRequestSchema groupsClaim", () => {
  const base = { issuer: "https://idp.test", clientId: "c", clientSecret: "s", allowedEmailDomain: "acme.test" };

  it.each(["groups", "https://x/groups", "x".repeat(64)])("accepts %j", (groupsClaim) => {
    expect(ssoConfigRequestSchema.safeParse({ ...base, groupsClaim }).success).toBe(true);
  });

  it.each(["", "x".repeat(65), "has space", "tab\there", 'quo"te', "gr\u00f6ups"])("rejects %j", (groupsClaim) => {
    expect(ssoConfigRequestSchema.safeParse({ ...base, groupsClaim }).success).toBe(false);
  });

  it("allows omitting it", () => {
    expect(ssoConfigRequestSchema.safeParse(base).success).toBe(true);
  });
});

describe("audit request schemas", () => {
  it.each(["2026-02-30T00:00:00Z", "2026-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "2026-01-01T24:00:00Z"])("refuses the instant %s, which Date.parse would roll into another day", (from) => {
    expect(auditEventsQuerySchema.safeParse({ from }).success).toBe(false);
  });

  it.each(["2026-01-01T00:00:00Z", "2024-02-29T12:00:00.5Z", "2026-12-31T23:59:59.999Z"])("accepts the instant %s", (from) => {
    expect(auditEventsQuerySchema.safeParse({ from }).success).toBe(true);
  });

  it.each([" https://siem.example/in", "https://siem.example/in ", "https://siem.example/in\n", "https://siem.exa\tmple/in", "https://siem.example/\u0000in"])("refuses the SIEM url %j, which `new URL` would quietly change", (url) => {
    expect(auditSiemRequestSchema.safeParse({ url, hmacSecret: "s".repeat(16), enabled: true }).success).toBe(false);
  });

  it("accepts a plain https SIEM url", () => {
    expect(auditSiemRequestSchema.safeParse({ url: "https://siem.example/in", hmacSecret: "s".repeat(16), enabled: true }).success).toBe(true);
  });
});

describe("hasSpaceOrControl", () => {
  it.each(Array.from({ length: 0x21 }, (_, c) => c))("rejects code point %i (C0 control or space)", (c) => {
    expect(hasSpaceOrControl(`a${String.fromCharCode(c)}b`)).toBe(true);
  });
  it("rejects DEL", () => {
    expect(hasSpaceOrControl("a\x7fb")).toBe(true);
  });
  it.each([0x21, 0x7e, 0x80, 0x85, 0x9f, 0xa0, 0x100])("accepts code point %i", (c) => {
    expect(hasSpaceOrControl(`a${String.fromCharCode(c)}b`)).toBe(false);
  });
  it("accepts the empty string", () => {
    expect(hasSpaceOrControl("")).toBe(false);
  });
});
