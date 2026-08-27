import { describe, expect, it, vi } from "vitest";

import { ConfluenceExportConfigNotFoundError } from "./errors.js";
import { DisableConfluenceExportConfig } from "./disable-confluence-export-config.js";
import type { ConfluenceExportConfigStore } from "../domain/confluence-export-config.js";

describe("DisableConfluenceExportConfig", () => {
  it("delegates to the store's disable(), keyed by tenantId only", async () => {
    const disable = vi.fn(async () => {});
    const store: Pick<ConfluenceExportConfigStore, "disable"> = { disable };
    const useCase = new DisableConfluenceExportConfig({ confluenceExportConfigStore: store });

    await useCase.execute({ tenantId: "tenant-1" });

    expect(disable).toHaveBeenCalledWith("tenant-1");
  });

  it("propagates ConfluenceExportConfigNotFoundError when the tenant has no config row", async () => {
    const disable = vi.fn(async () => {
      throw new ConfluenceExportConfigNotFoundError("tenant-1");
    });
    const store: Pick<ConfluenceExportConfigStore, "disable"> = { disable };
    const useCase = new DisableConfluenceExportConfig({ confluenceExportConfigStore: store });

    await expect(useCase.execute({ tenantId: "tenant-1" })).rejects.toBeInstanceOf(ConfluenceExportConfigNotFoundError);
  });
});
