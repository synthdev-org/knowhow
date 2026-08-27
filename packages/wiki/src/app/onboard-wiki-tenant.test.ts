import { describe, expect, it, vi } from "vitest";

import { OnboardWikiTenant } from "./onboard-wiki-tenant.js";
import type { StructureStore } from "../domain/ports.js";

describe("OnboardWikiTenant", () => {
  it("delegates to StructureStore.upsertTenantConfig, defaulting status to active", async () => {
    const upsertTenantConfig = vi.fn(async (tenantId: string, accessLevel: string, status: string) => ({
      tenantId,
      accessLevel: accessLevel as never,
      status: status as never,
      createdAt: "2026-07-24T00:00:00.000Z",
      updatedAt: "2026-07-24T00:00:00.000Z",
    }));
    const structureStore: Pick<StructureStore, "upsertTenantConfig"> = { upsertTenantConfig };

    const useCase = new OnboardWikiTenant({ structureStore });
    const result = await useCase.execute("t-1", "internal");

    expect(upsertTenantConfig).toHaveBeenCalledWith("t-1", "internal", "active");
    expect(result.status).toBe("active");
  });

  it("honors an explicit status override (e.g. go-live-pending)", async () => {
    const upsertTenantConfig = vi.fn(async (tenantId: string, accessLevel: string, status: string) => ({
      tenantId,
      accessLevel: accessLevel as never,
      status: status as never,
      createdAt: "2026-07-24T00:00:00.000Z",
      updatedAt: "2026-07-24T00:00:00.000Z",
    }));
    const structureStore: Pick<StructureStore, "upsertTenantConfig"> = { upsertTenantConfig };

    const useCase = new OnboardWikiTenant({ structureStore });
    await useCase.execute("t-1", "internal", "go-live-pending");

    expect(upsertTenantConfig).toHaveBeenCalledWith("t-1", "internal", "go-live-pending");
  });
});
