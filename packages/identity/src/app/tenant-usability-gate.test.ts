// Unit test for isTenantUsable (rule-testing rule 1). Fakes the
// TenantResolver port (rule-testing rule 4).

import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { isTenantUsable } from "./tenant-usability-gate.js";

describe("isTenantUsable", () => {
  it("returns true when TenantResolver resolves the tenant as usable", async () => {
    const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: "shared" }) };

    await expect(isTenantUsable(tenantResolver, "tenant-1")).resolves.toBe(true);
  });

  it("returns false when TenantResolver resolves the tenant as suspended/offboarding/not_found", async () => {
    const tenantResolver: TenantResolver = { resolve: async () => ({ ok: false, reason: "suspended" }) };

    await expect(isTenantUsable(tenantResolver, "tenant-1")).resolves.toBe(false);
  });

  it("passes the exact tenantId through to TenantResolver.resolve", async () => {
    let receivedTenantId: string | undefined;
    const tenantResolver: TenantResolver = {
      resolve: async (tenantId) => {
        receivedTenantId = tenantId;
        return { ok: true, dbTarget: "shared" };
      },
    };

    await isTenantUsable(tenantResolver, "tenant-42");

    expect(receivedTenantId).toBe("tenant-42");
  });
});
