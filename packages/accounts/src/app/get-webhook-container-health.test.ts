// Unit test for GetAccountWebhookContainerHealth (rule-testing rule 4 —
// faked GetWebhookContainerHealth use case from @knowhow/connectors-webhook).

import { describe, expect, it, vi } from "vitest";

import type { WebhookContainerHealth } from "@knowhow/connectors-webhook";

import { ForbiddenError } from "../domain/errors.js";
import { GetAccountWebhookContainerHealth } from "./get-webhook-container-health.js";

const HEALTH: WebhookContainerHealth = {
  lastReceivedAt: "2026-08-05T00:00:00.000Z",
  lastDeliveredAt: "2026-08-05T00:00:05.000Z",
  lastError: null,
  lastErrorAt: null,
  parkedCount: 0,
  reconciliationQuarantinedCount: 0,
};

describe("GetAccountWebhookContainerHealth.execute", () => {
  it("rejects a member acting user before touching the GetWebhookContainerHealth port", async () => {
    const getWebhookContainerHealth = { execute: vi.fn(async () => HEALTH) };
    const useCase = new GetAccountWebhookContainerHealth({ getWebhookContainerHealth });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: "t-1", containerId: "container-1" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(getWebhookContainerHealth.execute).not.toHaveBeenCalled();
  });

  it("delegates to the GetWebhookContainerHealth port for an admin acting user, returning its result verbatim", async () => {
    const getWebhookContainerHealth = { execute: vi.fn(async () => HEALTH) };
    const useCase = new GetAccountWebhookContainerHealth({ getWebhookContainerHealth });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1", containerId: "container-1" })).resolves.toEqual(HEALTH);
    expect(getWebhookContainerHealth.execute).toHaveBeenCalledWith({ tenantId: "t-1", containerId: "container-1" });
  });

  it("returns null verbatim on a miss", async () => {
    const getWebhookContainerHealth = { execute: vi.fn(async () => null) };
    const useCase = new GetAccountWebhookContainerHealth({ getWebhookContainerHealth });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1", containerId: "unknown" })).resolves.toBeNull();
  });
});
