// tenancy/app's management use case (docs/plans/plan-phase-4.md "Additive
// management use cases"). Orchestrates the `TenantProvisioner` port —
// tenancy/'s own public surface for creating a tenant. Exists specifically so
// the M2 system E2E can seed its `tenancy.tenant` fixture through a public
// entry point, never raw SQL against tenancy/'s internals (rule-testing
// rule 8). Additive to the already-frozen `TenantResolver` port — a new
// class/port, not a signature change to it.

import type { ProvisionTenantInput, ProvisionTenantResult, TenantProvisioner } from "../domain/tenant-provisioner.js";

export interface ProvisionTenantDeps {
  tenantProvisioner: TenantProvisioner;
}

export class ProvisionTenant {
  constructor(private readonly deps: ProvisionTenantDeps) {}

  async execute(input: ProvisionTenantInput): Promise<ProvisionTenantResult> {
    return this.deps.tenantProvisioner.provision(input);
  }
}
