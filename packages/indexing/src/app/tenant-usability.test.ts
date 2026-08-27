// Unit tests for assertTenantUsable/TenantUnusableError — the shared guard
// every ingest use case runs before calling DocumentStore.

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { describe, expect, it, vi } from "vitest";

import { assertTenantUsable, TenantUnusableError } from "./tenant-usability.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

describe("assertTenantUsable", () => {
  it("resolves without throwing when the tenant is usable", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });

    await expect(assertTenantUsable(tenantResolver, "tenant-1", "index document")).resolves.toBeUndefined();
  });

  it.each(["not_found", "suspended", "offboarding"] as const)(
    "throws TenantUnusableError carrying the reason '%s'",
    async (reason) => {
      const tenantResolver = fakeTenantResolver({ ok: false, reason });

      const error = await assertTenantUsable(tenantResolver, "tenant-1", "index document").catch((e) => e);

      expect(error).toBeInstanceOf(TenantUnusableError);
      expect((error as TenantUnusableError).reason).toBe(reason);
      expect((error as TenantUnusableError).tenantID).toBe("tenant-1");
      expect((error as Error).message).toContain(reason);
      expect((error as Error).message).toContain("index document");
    },
  );
});
