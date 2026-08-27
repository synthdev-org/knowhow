// Unit test for GetLicenseStatus (rule-testing rule 4 — faked
// LicenseStatusProvider port). spec-licensing.md Decision 5: informational,
// not a mutation — `read TenantSettings` is granted to BOTH roles
// unconditionally (domain/authorization.ts), unlike every OTHER
// `TenantSettings` action, which is admin-only.

import { describe, expect, it } from "vitest";

import { GetLicenseStatus } from "./get-license-status.js";
import { TENANT_ID, fakeLicenseStatusProvider } from "./test-support.js";

describe("GetLicenseStatus.execute", () => {
  it.each([
    { state: "valid" as const },
    { state: "warning" as const, reason: "trial_expired" as const, notValidSince: new Date("2026-07-01T00:00:00.000Z"), disablesAt: new Date("2026-07-31T00:00:00.000Z") },
    { state: "disabled" as const, reason: "revoked" as const, notValidSince: new Date("2026-06-01T00:00:00.000Z") },
  ])("returns the provider's status verbatim for an admin ($state)", async (status) => {
    const licenseStatusProvider = fakeLicenseStatusProvider(status);
    const useCase = new GetLicenseStatus({ licenseStatusProvider });

    await expect(useCase.execute({ actingRole: "admin", tenantId: TENANT_ID })).resolves.toEqual(status);
    expect(licenseStatusProvider.calls).toEqual([TENANT_ID]);
  });

  it("returns the provider's status verbatim for a member — informational reads are granted to both roles", async () => {
    const licenseStatusProvider = fakeLicenseStatusProvider({ state: "valid" });
    const useCase = new GetLicenseStatus({ licenseStatusProvider });

    await expect(useCase.execute({ actingRole: "member", tenantId: TENANT_ID })).resolves.toEqual({ state: "valid" });
  });

  // JUDGMENT CALL (flagged in the final report): the brief's original
  // sketch imagined `GetLicenseStatusInput` carrying a caller-built
  // `AppAbility` directly, which would let a test construct a
  // zero-rules ability and assert `execute` throws ForbiddenError before
  // ever calling the port. This use case instead follows the SIBLING
  // convention every other accounts/app use case actually uses
  // (list-members.ts, change-role.ts, ...): `actingRole: Role`, with
  // `defineAbilityFor`/`assertCan` invoked internally — per the brief's own
  // instruction to copy the real calling convention over the illustrative
  // sketch. Under that shape there is no way to feed `execute` a role that
  // both type-checks and fails `read TenantSettings` (both real roles pass,
  // spec-licensing.md Decision 5) — so the "assertCan gate is genuinely
  // wired" proof is exhaustively covered instead at the cheapest layer that
  // can express it (rule-testing rule 9): domain/authorization.test.ts's
  // full role/action/subject table, which includes
  // `{ role, action: "read", subject: "TenantSettings" }` for both roles
  // and would fail loudly if `can("read", "TenantSettings")` were ever
  // dropped from domain/authorization.ts.
});
