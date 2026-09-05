// Unit test for UpdateEnrichmentLayerConfig (rule-testing rule 4 — faked
// EnrichmentLayerConfigAdmin port from @knowhow/indexing). docs/plans/
// plan-improve-code-indexing.md Phase 3: `manage, "EnrichmentLayerConfig"` is
// admin-only — mirrors update-wiki-confluence-export-config.test.ts's own
// structure, plus this use case's own additional empty-input guard.

import { describe, expect, it, vi } from "vitest";

import type { EnrichmentLayerConfigView } from "@knowhow/indexing";

import { ForbiddenError, ValidationError } from "../domain/errors.js";
import { UpdateEnrichmentLayerConfig } from "./update-enrichment-layer-config.js";

const RESULT_VIEW: EnrichmentLayerConfigView = {
  source: "code",
  layer2Enabled: true,
  layer4Enabled: false,
  layer2IsDefault: false,
  layer4IsDefault: false,
};

describe("UpdateEnrichmentLayerConfig.execute", () => {
  it("rejects a member with ForbiddenError before touching the port", async () => {
    const enrichmentLayerConfigAdmin = { set: vi.fn(async () => RESULT_VIEW) };
    const useCase = new UpdateEnrichmentLayerConfig({ enrichmentLayerConfigAdmin });

    await expect(useCase.execute({ actingRole: "member", tenantId: "tenant-a", source: "code", layer2Enabled: true })).rejects.toBeInstanceOf(ForbiddenError);
    expect(enrichmentLayerConfigAdmin.set).not.toHaveBeenCalled();
  });

  it("allows an admin and returns the port's result verbatim", async () => {
    const enrichmentLayerConfigAdmin = { set: vi.fn(async () => RESULT_VIEW) };
    const useCase = new UpdateEnrichmentLayerConfig({ enrichmentLayerConfigAdmin });

    await expect(
      useCase.execute({ actingRole: "admin", tenantId: "tenant-a", source: "code", layer2Enabled: true }),
    ).resolves.toEqual(RESULT_VIEW);
  });

  it("passes only the fields the caller supplied through to the port — an omitted field stays undefined, not defaulted here (partial-update behavior)", async () => {
    const enrichmentLayerConfigAdmin = { set: vi.fn(async () => RESULT_VIEW) };
    const useCase = new UpdateEnrichmentLayerConfig({ enrichmentLayerConfigAdmin });

    await useCase.execute({ actingRole: "admin", tenantId: "tenant-a", source: "code", layer2Enabled: true });

    expect(enrichmentLayerConfigAdmin.set).toHaveBeenCalledWith("tenant-a", "code", { layer2Enabled: true, layer4Enabled: undefined });
  });

  it("passes only layer4Enabled through when only that field is supplied", async () => {
    const enrichmentLayerConfigAdmin = { set: vi.fn(async () => RESULT_VIEW) };
    const useCase = new UpdateEnrichmentLayerConfig({ enrichmentLayerConfigAdmin });

    await useCase.execute({ actingRole: "admin", tenantId: "tenant-a", source: "code", layer4Enabled: false });

    expect(enrichmentLayerConfigAdmin.set).toHaveBeenCalledWith("tenant-a", "code", { layer2Enabled: undefined, layer4Enabled: false });
  });

  it("rejects an all-omitted input with ValidationError before touching the port (empty-body rejection)", async () => {
    const enrichmentLayerConfigAdmin = { set: vi.fn(async () => RESULT_VIEW) };
    const useCase = new UpdateEnrichmentLayerConfig({ enrichmentLayerConfigAdmin });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "tenant-a", source: "code" })).rejects.toBeInstanceOf(ValidationError);
    expect(enrichmentLayerConfigAdmin.set).not.toHaveBeenCalled();
  });

  it("passes only the calling tenant's id through to the port", async () => {
    const enrichmentLayerConfigAdmin = { set: vi.fn(async () => RESULT_VIEW) };
    const useCase = new UpdateEnrichmentLayerConfig({ enrichmentLayerConfigAdmin });

    await useCase.execute({ actingRole: "admin", tenantId: "tenant-a", source: "code", layer2Enabled: true });

    expect(enrichmentLayerConfigAdmin.set).toHaveBeenCalledTimes(1);
    expect(enrichmentLayerConfigAdmin.set).toHaveBeenCalledWith("tenant-a", expect.anything(), expect.anything());
  });
});
