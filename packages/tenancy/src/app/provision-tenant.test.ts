// Unit test for the ProvisionTenant use case (rule-testing rule 4 — faked
// TenantProvisioner port, never a real adapter).

import { describe, expect, it } from "vitest";

import { ProvisionTenant } from "./provision-tenant.js";
import type { ProvisionTenantInput, ProvisionTenantResult, TenantProvisioner } from "../domain/tenant-provisioner.js";

function fakeProvisioner(result: ProvisionTenantResult): TenantProvisioner {
  return {
    provision: async (_input: ProvisionTenantInput) => result,
    provisionSoleTenant: async () => result.tenant,
  };
}

describe("ProvisionTenant.execute", () => {
  it("delegates to the TenantProvisioner port and returns its result — including the created flag — verbatim", async () => {
    const expected: ProvisionTenantResult = {
      tenant: { id: "t-1", key: "acme", name: "Acme Corp", status: "active" },
      created: true,
    };
    const useCase = new ProvisionTenant({ tenantProvisioner: fakeProvisioner(expected) });

    await expect(useCase.execute({ key: "acme", name: "Acme Corp" })).resolves.toEqual(expected);
  });

  it("passes created: false through untouched for a pre-existing key", async () => {
    const expected: ProvisionTenantResult = {
      tenant: { id: "t-1", key: "acme", name: "Acme Corp", status: "active" },
      created: false,
    };
    const useCase = new ProvisionTenant({ tenantProvisioner: fakeProvisioner(expected) });

    await expect(useCase.execute({ key: "acme", name: "Acme Corp" })).resolves.toEqual(expected);
  });
});
