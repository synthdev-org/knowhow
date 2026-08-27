// Unit test for CreateAccountWebhookContainer (rule-testing rule 4 — faked
// WebhookContainerAdmin port from @knowhow/connectors-webhook).

import { describe, expect, it } from "vitest";

import type {
  CreateWebhookContainerInput,
  WebhookContainer,
  WebhookContainerAdmin,
} from "@knowhow/connectors-webhook";

import { ForbiddenError } from "../domain/errors.js";
import { CreateAccountWebhookContainer } from "./create-webhook-container.js";

function fakeAdmin(
  result: WebhookContainer,
  calls: CreateWebhookContainerInput[],
): WebhookContainerAdmin {
  return {
    create: async (input: CreateWebhookContainerInput) => {
      calls.push(input);
      return result;
    },
    update: async () => {
      throw new Error("not used by this test");
    },
    disable: async () => {
      throw new Error("not used by this test");
    },
  };
}

const container: WebhookContainer = {
  tenantId: "t-1",
  id: "container-1",
  name: "Zapier feed",
  fieldMapping: { sourceId: "data.id", content: "data.body" },
  format: "markdown",
  scopes: ["team:eng"],
  trustTier: 3,
  sensitivity: "internal",
  status: "active",
  signingSecretCiphertext: null,
  signingHeaderName: null,
  signingToleranceSeconds: 300,
  fullSyncEnabled: false,
  lastReconciliationAt: null,
  lastReconciliationDeletedCount: null,
  lastReconciliationError: null,
  createdAt: "2026-08-05T00:00:00.000Z",
  updatedAt: "2026-08-05T00:00:00.000Z",
};

const baseInput = {
  tenantId: "t-1",
  name: "Zapier feed",
  fieldMapping: { sourceId: "data.id", content: "data.body" },
  format: "markdown" as const,
  scopes: ["team:eng"],
  trustTier: 3 as const,
  sensitivity: "internal" as const,
};

describe("CreateAccountWebhookContainer.execute", () => {
  it("rejects a member acting user before touching the WebhookContainerAdmin port", async () => {
    const calls: CreateWebhookContainerInput[] = [];
    const useCase = new CreateAccountWebhookContainer({
      webhookContainerAdmin: fakeAdmin(container, calls),
    });

    await expect(
      useCase.execute({ actingRole: "member", ...baseInput }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("delegates to the WebhookContainerAdmin port for an admin acting user, returning its result verbatim", async () => {
    const calls: CreateWebhookContainerInput[] = [];
    const useCase = new CreateAccountWebhookContainer({
      webhookContainerAdmin: fakeAdmin(container, calls),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toEqual(container);
    expect(calls).toEqual([baseInput]);
  });

  // plan-webhook-completion.md Phase 2 — HMAC signing fields pass through.
  it("passes signingSecret/signingHeaderName/signingToleranceSeconds through to the WebhookContainerAdmin port unchanged", async () => {
    const calls: CreateWebhookContainerInput[] = [];
    const useCase = new CreateAccountWebhookContainer({
      webhookContainerAdmin: fakeAdmin(container, calls),
    });

    await useCase.execute({
      actingRole: "admin",
      ...baseInput,
      signingSecret: "sixteen-char-secret",
      signingHeaderName: "x-webhook-signature",
      signingToleranceSeconds: 60,
    });

    expect(calls).toEqual([
      { ...baseInput, signingSecret: "sixteen-char-secret", signingHeaderName: "x-webhook-signature", signingToleranceSeconds: 60 },
    ]);
  });

  // plan-webhook-completion.md Phase 4 — fullSyncEnabled pass-through.
  it("passes fullSyncEnabled through to the WebhookContainerAdmin port unchanged", async () => {
    const calls: CreateWebhookContainerInput[] = [];
    const useCase = new CreateAccountWebhookContainer({
      webhookContainerAdmin: fakeAdmin(container, calls),
    });

    await useCase.execute({ actingRole: "admin", ...baseInput, fullSyncEnabled: true });

    expect(calls).toEqual([{ ...baseInput, fullSyncEnabled: true }]);
  });
});
