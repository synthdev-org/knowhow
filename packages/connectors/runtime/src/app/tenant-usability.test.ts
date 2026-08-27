import { describe, expect, it } from "vitest";

import { assertTenantUsable, TenantUnusableError } from "./tenant-usability.js";
import { fakeTenantResolver } from "./test-support.js";

describe("assertTenantUsable", () => {
  it("resolves silently when the tenant is usable", async () => {
    await expect(assertTenantUsable(fakeTenantResolver({ ok: true, dbTarget: null }), "t1", "do a thing")).resolves.toBeUndefined();
  });

  it("throws TenantUnusableError with the resolver's reason when unusable", async () => {
    const resolver = fakeTenantResolver({ ok: false, reason: "offboarding" });
    await expect(assertTenantUsable(resolver, "t1", "do a thing")).rejects.toThrow(TenantUnusableError);
    await expect(assertTenantUsable(resolver, "t1", "do a thing")).rejects.toMatchObject({
      tenantID: "t1",
      reason: "offboarding",
    });
  });
});
