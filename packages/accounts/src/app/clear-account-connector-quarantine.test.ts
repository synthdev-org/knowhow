// Unit test for ClearAccountConnectorQuarantine (rule-testing rule 4 —
// faked ClearConnectorQuarantine port from @knowhow/connectors-runtime).
// spec-connector-health.md Decision 2: `manage, "ConnectorHealth"` is
// admin-only — mirrors retry-account-connector-sync.test.ts's own structure.

import { describe, expect, it, vi } from "vitest";

import { ForbiddenError } from "../domain/errors.js";
import { ClearAccountConnectorQuarantine } from "./clear-account-connector-quarantine.js";

describe("ClearAccountConnectorQuarantine.execute", () => {
  it("delegates to ClearConnectorQuarantine with the resolved tenantId for an admin", async () => {
    const clearConnectorQuarantine = { execute: vi.fn(async () => ({ cleared: true })) };
    const useCase = new ClearAccountConnectorQuarantine({ clearConnectorQuarantine });

    const result = await useCase.execute({
      actingRole: "admin",
      tenantId: "tenant-a",
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
    });

    expect(result).toEqual({ cleared: true });
    expect(clearConnectorQuarantine.execute).toHaveBeenCalledWith("tenant-a", "acme-confluence", "ARCH");
  });

  it("rejects a member — manage, 'ConnectorHealth' is admin-only", async () => {
    const clearConnectorQuarantine = { execute: vi.fn() };
    const useCase = new ClearAccountConnectorQuarantine({ clearConnectorQuarantine });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: "tenant-a", connectorInstance: "acme-confluence", containerKey: "ARCH" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(clearConnectorQuarantine.execute).not.toHaveBeenCalled();
  });
});
