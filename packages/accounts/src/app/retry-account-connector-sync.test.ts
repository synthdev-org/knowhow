// Unit test for RetryAccountConnectorSync (rule-testing rule 4 — faked
// RetryConnectorSync port from @knowhow/connectors-runtime). spec-connector-
// health.md Decision 2: `manage, "ConnectorHealth"` is admin-only — mirrors
// get-connector-health.test.ts's own structure.

import { describe, expect, it, vi } from "vitest";

import { ForbiddenError } from "../domain/errors.js";
import { RetryAccountConnectorSync } from "./retry-account-connector-sync.js";

describe("RetryAccountConnectorSync.execute", () => {
  it("delegates to RetryConnectorSync with the resolved tenantId for an admin", async () => {
    const retryConnectorSync = { execute: vi.fn(async () => ({ status: "requested" as const })) };
    const useCase = new RetryAccountConnectorSync({ retryConnectorSync });

    const result = await useCase.execute({
      actingRole: "admin",
      tenantId: "tenant-a",
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
    });

    expect(result).toEqual({ status: "requested" });
    expect(retryConnectorSync.execute).toHaveBeenCalledWith("tenant-a", "acme-confluence", "ARCH");
  });

  it("rejects a member — manage, 'ConnectorHealth' is admin-only", async () => {
    const retryConnectorSync = { execute: vi.fn() };
    const useCase = new RetryAccountConnectorSync({ retryConnectorSync });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: "tenant-a", connectorInstance: "acme-confluence", containerKey: "ARCH" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(retryConnectorSync.execute).not.toHaveBeenCalled();
  });
});
