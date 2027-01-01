import { describe, expect, it } from "vitest";

import { assertCan, defineAbilityFor } from "./authorization.js";
import { ForbiddenError } from "./errors.js";
import type { Role } from "./role.js";

// Direct table of (role, action, subject) -> allowed, per spec-accounts.md's
// "Testing implications" — every action/subject pair the ability rules
// define, for BOTH roles, including the negative cases.
const cases: Array<{ role: Role; action: string; subject: string; allowed: boolean }> = [
  // spec-agent-notes.md D13 — members create/read/revoke (ownership is checked in the use case); only admins manage.
  { role: "member", action: "create", subject: "AgentKey", allowed: true },
  { role: "member", action: "read", subject: "AgentKey", allowed: true },
  { role: "member", action: "revoke", subject: "AgentKey", allowed: true },
  { role: "member", action: "manage", subject: "AgentKey", allowed: false },
  { role: "admin", action: "create", subject: "AgentKey", allowed: true },
  { role: "admin", action: "read", subject: "AgentKey", allowed: true },
  { role: "admin", action: "revoke", subject: "AgentKey", allowed: true },
  { role: "admin", action: "manage", subject: "AgentKey", allowed: true },
  // spec-shared-memory.md D6 — admin delete-by-ref only.
  { role: "member", action: "delete", subject: "AgentNote", allowed: false },
  { role: "admin", action: "delete", subject: "AgentNote", allowed: true },
  { role: "member", action: "read", subject: "Member", allowed: true },
  { role: "member", action: "invite", subject: "Member", allowed: false },
  { role: "member", action: "changeRole", subject: "Member", allowed: false },
  { role: "member", action: "remove", subject: "Member", allowed: false },
  { role: "member", action: "manage", subject: "ApiKey", allowed: false },
  { role: "member", action: "manage", subject: "TenantSettings", allowed: false },
  // spec-licensing.md Decision 5 — GetLicenseStatus is informational, not a
  // mutation: unconditional, unlike every other TenantSettings action above.
  { role: "member", action: "read", subject: "TenantSettings", allowed: true },
  // plan-deliver-webhook-connector.md Phase 3 — admin-only, same shape as
  // `manage ApiKey` above.
  { role: "member", action: "manage", subject: "WebhookContainer", allowed: false },
  { role: "member", action: "manage", subject: "WebhookToken", allowed: false },
  // spec-reconciliation.md decision 7 — ListConflicts is informational, not
  // a mutation: unconditional, same shape as `read TenantSettings` above.
  { role: "member", action: "read", subject: "FactConflict", allowed: true },
  { role: "member", action: "dismiss", subject: "FactConflict", allowed: false },
  { role: "member", action: "revert", subject: "FactConflict", allowed: false },
  // docs/specs/spec-connector-health.md Decision 2/3; plan-deliver-
  // connector-health.md WP5 — the three remediation actions are admin-only.
  { role: "member", action: "manage", subject: "ConnectorHealth", allowed: false },
  { role: "member", action: "read", subject: "SsoConfig", allowed: true },
  { role: "member", action: "manage", subject: "SsoConfig", allowed: false },
  { role: "member", action: "manage", subject: "AuditExport", allowed: false },
  { role: "member", action: "read", subject: "AuditExport", allowed: false },
  { role: "member", action: "read", subject: "ConnectorDiagnostics", allowed: false },
  // spec-llm-usage-dashboard.md Decision 2 — read is unconditional (any
  // active member); no `manage` rule exists for this subject at all (this
  // feature has nothing to mutate), same shape as `read TenantSettings`/
  // `read FactConflict`/`read ConnectorHealth` above.
  { role: "member", action: "read", subject: "LlmUsage", allowed: true },
  // docs/plans/plan-complete-wiki.md Phase 4 — admin-only, same shape as
  // `manage ApiKey`/`manage WebhookContainer` above; no
  // unconditional `read` grant exists for this subject (this file's own
  // header comment on `defineAbilityFor`).
  { role: "member", action: "manage", subject: "WikiConfluenceExportConfig", allowed: false },
  // docs/plans/plan-oidc-machine-credentials.md Phase 3 — admin-only, same
  // shape as `manage ApiKey`/`manage WebhookContainer`/
  // `manage WikiConfluenceExportConfig` above.
  { role: "member", action: "manage", subject: "OAuthClient", allowed: false },
  // docs/plans/plan-improve-code-indexing.md Phase 3 — read is unconditional
  // (any active member); manage (UpdateEnrichmentLayerConfig) is admin-only,
  // same shape as `read TenantSettings` above.
  { role: "member", action: "read", subject: "EnrichmentLayerConfig", allowed: true },
  { role: "member", action: "manage", subject: "EnrichmentLayerConfig", allowed: false },
  { role: "member", action: "read", subject: "MemoryCosting", allowed: true },
  { role: "member", action: "manage", subject: "MemoryCosting", allowed: false },
  { role: "member", action: "read", subject: "IndexingPolicy", allowed: true },
  { role: "member", action: "manage", subject: "IndexingPolicy", allowed: false },
  { role: "member", action: "read", subject: "Project", allowed: true },
  { role: "member", action: "manage", subject: "Project", allowed: false },
  { role: "member", action: "read", subject: "Group", allowed: true },
  { role: "member", action: "manage", subject: "Group", allowed: false },
  { role: "member", action: "read", subject: "ConventionRule", allowed: false },
  { role: "member", action: "manage", subject: "ConventionRule", allowed: false },

  { role: "admin", action: "read", subject: "Member", allowed: true },
  { role: "admin", action: "invite", subject: "Member", allowed: true },
  { role: "admin", action: "changeRole", subject: "Member", allowed: true },
  { role: "admin", action: "remove", subject: "Member", allowed: true },
  { role: "admin", action: "manage", subject: "ApiKey", allowed: true },
  { role: "admin", action: "manage", subject: "TenantSettings", allowed: true },
  { role: "admin", action: "read", subject: "TenantSettings", allowed: true },
  { role: "admin", action: "manage", subject: "WebhookContainer", allowed: true },
  { role: "admin", action: "manage", subject: "WebhookToken", allowed: true },
  { role: "admin", action: "read", subject: "FactConflict", allowed: true },
  { role: "admin", action: "dismiss", subject: "FactConflict", allowed: true },
  { role: "admin", action: "revert", subject: "FactConflict", allowed: true },
  { role: "admin", action: "manage", subject: "ConnectorHealth", allowed: true },
  { role: "admin", action: "read", subject: "SsoConfig", allowed: true },
  { role: "admin", action: "manage", subject: "SsoConfig", allowed: true },
  { role: "admin", action: "manage", subject: "AuditExport", allowed: true },
  { role: "admin", action: "read", subject: "LlmUsage", allowed: true },
  { role: "admin", action: "manage", subject: "WikiConfluenceExportConfig", allowed: true },
  { role: "admin", action: "manage", subject: "OAuthClient", allowed: true },
  { role: "admin", action: "read", subject: "EnrichmentLayerConfig", allowed: true },
  { role: "admin", action: "manage", subject: "EnrichmentLayerConfig", allowed: true },
  { role: "admin", action: "read", subject: "MemoryCosting", allowed: true },
  { role: "admin", action: "manage", subject: "MemoryCosting", allowed: true },
  { role: "admin", action: "read", subject: "IndexingPolicy", allowed: true },
  { role: "admin", action: "manage", subject: "IndexingPolicy", allowed: true },
  { role: "admin", action: "read", subject: "Project", allowed: true },
  { role: "admin", action: "manage", subject: "Project", allowed: true },
  { role: "admin", action: "read", subject: "Group", allowed: true },
  { role: "admin", action: "manage", subject: "Group", allowed: true },
  { role: "admin", action: "read", subject: "ConventionRule", allowed: true },
  { role: "admin", action: "manage", subject: "ConventionRule", allowed: true },
  { role: "admin", action: "read", subject: "ConnectorDiagnostics", allowed: true },
];

describe("defineAbilityFor", () => {
  for (const { role, action, subject, allowed } of cases) {
    it(`${role} ${allowed ? "can" : "cannot"} ${action} ${subject}`, () => {
      const ability = defineAbilityFor(role);
      expect(ability.can(action, subject)).toBe(allowed);
    });
  }
});

describe("assertCan", () => {
  for (const { role, action, subject, allowed } of cases) {
    it(`${allowed ? "allows" : "rejects"} ${role} to ${action} ${subject}`, () => {
      const ability = defineAbilityFor(role);
      if (allowed) {
        expect(() => assertCan(ability, action, subject)).not.toThrow();
      } else {
        expect(() => assertCan(ability, action, subject)).toThrow(ForbiddenError);
      }
    });
  }

  it("member's read grant on Member does not leak to an unrelated subject (subject scoping, not a blanket grant)", () => {
    // CASL treats an empty-string subject literal as matching ANY subject
    // (verified directly against @casl/ability: `can("read", "")` grants
    // `ability.can("read", "Member")` AND `ability.can("read", "Whatever")`
    // alike) — so a StringLiteral mutant collapsing `"Member"` to `""` in
    // `can("read", "Member")` would otherwise survive every case in the
    // table above (which only ever checks the exact intended subject, never
    // an unrelated one). This asserts the grant is actually scoped.
    const ability = defineAbilityFor("member");
    expect(ability.can("read", "SomeUnrelatedSubject")).toBe(false);
  });

  it("admin's Member-scoped grants (invite/changeRole/remove) do not leak to an unrelated subject", () => {
    const ability = defineAbilityFor("admin");
    expect(ability.can("invite", "SomeUnrelatedSubject")).toBe(false);
    expect(ability.can("changeRole", "SomeUnrelatedSubject")).toBe(false);
    expect(ability.can("remove", "SomeUnrelatedSubject")).toBe(false);
  });

  it("admin's manage grant (ApiKey/TenantSettings) does not leak to an unrelated subject", () => {
    const ability = defineAbilityFor("admin");
    expect(ability.can("manage", "SomeUnrelatedSubject")).toBe(false);
  });

  it("includes the attempted action/subject in a thrown ForbiddenError", () => {
    const ability = defineAbilityFor("member");
    try {
      assertCan(ability, "invite", "Member");
      throw new Error("expected assertCan to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ForbiddenError);
      const forbidden = err as ForbiddenError;
      expect(forbidden.action).toBe("invite");
      expect(forbidden.subject).toBe("Member");
    }
  });
});
