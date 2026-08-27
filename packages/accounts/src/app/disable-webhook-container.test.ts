// Unit test for DisableAccountWebhookContainer (rule-testing rule 4 — faked
// WebhookContainerAdmin port from @knowhow/connectors-webhook).

import { describe, expect, it } from "vitest";

import type { DisableWebhookContainerInput, WebhookContainerAdmin } from "@knowhow/connectors-webhook";

import { ForbiddenError } from "../domain/errors.js";
import { DisableAccountWebhookContainer } from "./disable-webhook-container.js";

function fakeAdmin(calls: DisableWebhookContainerInput[]): WebhookContainerAdmin {
  return {
    create: async () => {
      throw new Error("not used by this test");
    },
    update: async () => {
      throw new Error("not used by this test");
    },
    disable: async (input: DisableWebhookContainerInput) => {
      calls.push(input);
    },
  };
}

describe("DisableAccountWebhookContainer.execute", () => {
  it("rejects a member acting user before touching the WebhookContainerAdmin port", async () => {
    const calls: DisableWebhookContainerInput[] = [];
    const useCase = new DisableAccountWebhookContainer({ webhookContainerAdmin: fakeAdmin(calls) });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: "t-1", id: "container-1" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("delegates to the WebhookContainerAdmin port for an admin acting user", async () => {
    const calls: DisableWebhookContainerInput[] = [];
    const useCase = new DisableAccountWebhookContainer({ webhookContainerAdmin: fakeAdmin(calls) });

    await useCase.execute({ actingRole: "admin", tenantId: "t-1", id: "container-1" });

    expect(calls).toEqual([{ tenantId: "t-1", id: "container-1" }]);
  });
});
