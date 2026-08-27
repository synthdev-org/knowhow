import { describe, expect, it, vi } from "vitest";

import { WebhookContainerNotFoundError } from "../domain/errors.js";
import { DisableWebhookContainer } from "./disable-webhook-container.js";

describe("DisableWebhookContainer", () => {
  it("disables an existing container", async () => {
    const disable = vi.fn(async () => true);
    const useCase = new DisableWebhookContainer({ webhookContainerStore: { disable } });

    await useCase.execute({ tenantId: "tenant-1", id: "container-1" });

    expect(disable).toHaveBeenCalledWith("tenant-1", "container-1");
  });

  it("throws WebhookContainerNotFoundError when the store reports a miss", async () => {
    const disable = vi.fn(async () => false);
    const useCase = new DisableWebhookContainer({ webhookContainerStore: { disable } });

    await expect(useCase.execute({ tenantId: "tenant-1", id: "missing" })).rejects.toBeInstanceOf(WebhookContainerNotFoundError);
  });

  it("is idempotent — disabling an already-disabled container succeeds silently", async () => {
    const disable = vi.fn(async () => true);
    const useCase = new DisableWebhookContainer({ webhookContainerStore: { disable } });

    await expect(useCase.execute({ tenantId: "tenant-1", id: "container-1" })).resolves.toBeUndefined();
  });
});
