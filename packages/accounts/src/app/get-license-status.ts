// accounts/app's thin authorize-then-delegate wrapper around licensing/'s
// LicenseStatusProvider port (spec-licensing.md Decision 5's `GetLicenseStatus`
// management read, spec-accounts.md's amended text for it). Mirrors
// list-members.ts's exact shape: `actingRole`/`tenantId` input (never a
// caller-claimed AppAbility — every mutating/reading accounts/app use case
// builds its own ability from the session-resolved role, domain/
// authorization.ts's own header comment), `assertCan` before touching any
// port. `read TenantSettings` is granted to BOTH roles unconditionally
// (domain/authorization.ts) — informational, not a mutation.

import type { LicenseStatus, LicenseStatusProvider } from "@knowhow/licensing";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface GetLicenseStatusDeps {
  licenseStatusProvider: LicenseStatusProvider;
}

export interface GetLicenseStatusInput {
  actingRole: Role;
  tenantId: string;
}

export class GetLicenseStatus {
  constructor(private readonly deps: GetLicenseStatusDeps) {}

  async execute(input: GetLicenseStatusInput): Promise<LicenseStatus> {
    assertCan(defineAbilityFor(input.actingRole), "read", "TenantSettings");
    return this.deps.licenseStatusProvider.getStatus(input.tenantId);
  }
}
