// Unit test for GetEnrichmentLayerConfig (rule-testing rule 4 — faked
// EnrichmentLayerConfigAdmin port from @knowhow/indexing). docs/plans/
// plan-improve-code-indexing.md Phase 3: `read, "EnrichmentLayerConfig"` is
// granted to BOTH roles unconditionally — mirrors get-connector-health.test.ts's
// own structure.

import { describe, expect, it, vi } from "vitest";

import type { EnrichmentLayerConfigView } from "@knowhow/indexing";

import { GetEnrichmentLayerConfig } from "./get-enrichment-layer-config.js";

const TENANT_A_VIEW: EnrichmentLayerConfigView = {
  source: "code",
  layer2Enabled: false,
  layer4Enabled: false,
  layer2IsDefault: true,
  layer4IsDefault: true,
};

describe("GetEnrichmentLayerConfig.execute", () => {
  it("returns the port's result verbatim for an admin", async () => {
    const enrichmentLayerConfigAdmin = { get: vi.fn(async () => TENANT_A_VIEW) };
    const useCase = new GetEnrichmentLayerConfig({ enrichmentLayerConfigAdmin });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "tenant-a", source: "code" })).resolves.toEqual(TENANT_A_VIEW);
    expect(enrichmentLayerConfigAdmin.get).toHaveBeenCalledWith("tenant-a", "code");
  });

  it("returns the port's result verbatim for a member — informational reads are granted to both roles", async () => {
    const enrichmentLayerConfigAdmin = { get: vi.fn(async () => TENANT_A_VIEW) };
    const useCase = new GetEnrichmentLayerConfig({ enrichmentLayerConfigAdmin });

    await expect(useCase.execute({ actingRole: "member", tenantId: "tenant-a", source: "code" })).resolves.toEqual(TENANT_A_VIEW);
  });

  it("passes only the calling tenant's id through to the port — a session for tenant A never surfaces tenant B's data", async () => {
    const byTenant: Record<string, EnrichmentLayerConfigView> = {
      "tenant-a": TENANT_A_VIEW,
      "tenant-b": {
        source: "code",
        layer2Enabled: true,
        layer4Enabled: true,
        layer2IsDefault: false,
        layer4IsDefault: false,
      },
    };
    const enrichmentLayerConfigAdmin = { get: vi.fn(async (tenantId: string) => byTenant[tenantId]!) };
    const useCase = new GetEnrichmentLayerConfig({ enrichmentLayerConfigAdmin });

    const result = await useCase.execute({ actingRole: "admin", tenantId: "tenant-a", source: "code" });

    expect(result).toEqual(TENANT_A_VIEW);
    expect(enrichmentLayerConfigAdmin.get).toHaveBeenCalledTimes(1);
    expect(enrichmentLayerConfigAdmin.get).toHaveBeenCalledWith("tenant-a", "code");
  });

  it("passes the requested source through to the port unchanged", async () => {
    const enrichmentLayerConfigAdmin = { get: vi.fn(async () => TENANT_A_VIEW) };
    const useCase = new GetEnrichmentLayerConfig({ enrichmentLayerConfigAdmin });

    await useCase.execute({ actingRole: "admin", tenantId: "tenant-a", source: "confluence" });

    expect(enrichmentLayerConfigAdmin.get).toHaveBeenCalledWith("tenant-a", "confluence");
  });
});
