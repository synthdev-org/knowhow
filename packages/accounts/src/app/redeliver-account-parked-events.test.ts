// Unit test for RedeliverAccountParkedEvents (rule-testing rule 4 — faked
// RedeliverParkedEvents port from @knowhow/connectors-webhook). spec-connector-
// health.md Decision 2: `manage, "ConnectorHealth"` is admin-only — mirrors
// retry-account-connector-sync.test.ts's own structure.

import { describe, expect, it, vi } from "vitest";

import { ForbiddenError } from "../domain/errors.js";
import { RedeliverAccountParkedEvents } from "./redeliver-account-parked-events.js";

describe("RedeliverAccountParkedEvents.execute", () => {
  it("delegates to RedeliverParkedEvents with the resolved tenantId for an admin", async () => {
    const redeliverParkedEvents = { execute: vi.fn(async () => ({ status: "requested" as const })) };
    const useCase = new RedeliverAccountParkedEvents({ redeliverParkedEvents });

    const result = await useCase.execute({
      actingRole: "admin",
      tenantId: "tenant-a",
      id: "acme-webhook-container",
    });

    expect(result).toEqual({ status: "requested" });
    expect(redeliverParkedEvents.execute).toHaveBeenCalledWith("tenant-a", "acme-webhook-container");
  });

  it("rejects a member — manage, 'ConnectorHealth' is admin-only", async () => {
    const redeliverParkedEvents = { execute: vi.fn() };
    const useCase = new RedeliverAccountParkedEvents({ redeliverParkedEvents });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: "tenant-a", id: "acme-webhook-container" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(redeliverParkedEvents.execute).not.toHaveBeenCalled();
  });
});
