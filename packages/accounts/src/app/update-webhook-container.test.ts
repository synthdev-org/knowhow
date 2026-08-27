// Unit test for UpdateAccountWebhookContainer (rule-testing rule 4 — faked
// WebhookContainerAdmin port from @knowhow/connectors-webhook).

import { describe, expect, it } from "vitest";

import type {
  UpdateWebhookContainerInput,
  WebhookContainer,
  WebhookContainerAdmin,
} from "@knowhow/connectors-webhook";

import { ForbiddenError } from "../domain/errors.js";
import { UpdateAccountWebhookContainer } from "./update-webhook-container.js";

function fakeAdmin(
  result: WebhookContainer,
  calls: UpdateWebhookContainerInput[],
): WebhookContainerAdmin {
  return {
    create: async () => {
      throw new Error("not used by this test");
    },
    update: async (input: UpdateWebhookContainerInput) => {
      calls.push(input);
      return result;
    },
    disable: async () => {
      throw new Error("not used by this test");
    },
  };
}

const container: WebhookContainer = {
  tenantId: "t-1",
  id: "container-1",
  name: "Zapier feed (renamed)",
  fieldMapping: { sourceId: "data.id", content: "data.body" },
  format: "markdown",
  scopes: ["team:eng"],
  trustTier: 2,
  sensitivity: "restricted",
  status: "active",
  signingSecretCiphertext: null,
  signingHeaderName: null,
  signingToleranceSeconds: 300,
  fullSyncEnabled: false,
  lastReconciliationAt: null,
  lastReconciliationDeletedCount: null,
  lastReconciliationError: null,
  createdAt: "2026-08-05T00:00:00.000Z",
  updatedAt: "2026-08-05T01:00:00.000Z",
};

const baseInput = {
  tenantId: "t-1",
  id: "container-1",
  name: "Zapier feed (renamed)",
  fieldMapping: { sourceId: "data.id", content: "data.body" },
  format: "markdown" as const,
  scopes: ["team:eng"],
  trustTier: 2 as const,
  sensitivity: "restricted" as const,
};

describe("UpdateAccountWebhookContainer.execute", () => {
  it("rejects a member acting user before touching the WebhookContainerAdmin port", async () => {
    const calls: UpdateWebhookContainerInput[] = [];
    const useCase = new UpdateAccountWebhookContainer({
      webhookContainerAdmin: fakeAdmin(container, calls),
    });

    await expect(
      useCase.execute({ actingRole: "member", ...baseInput }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("delegates to the WebhookContainerAdmin port for an admin acting user, returning its result verbatim", async () => {
    const calls: UpdateWebhookContainerInput[] = [];
    const useCase = new UpdateAccountWebhookContainer({
      webhookContainerAdmin: fakeAdmin(container, calls),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toEqual(container);
    expect(calls).toEqual([baseInput]);
  });

  // plan-webhook-completion.md Phase 2 — HMAC signing fields pass through.
  it("passes signingSecret/signingHeaderName/signingToleranceSeconds through to the WebhookContainerAdmin port unchanged", async () => {
    const calls: UpdateWebhookContainerInput[] = [];
    const useCase = new UpdateAccountWebhookContainer({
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

  // plan-webhook-completion.md Phase 4 — fullSyncEnabled/clearSigningSecret
  // pass-through.
  it("passes fullSyncEnabled/clearSigningSecret through to the WebhookContainerAdmin port unchanged", async () => {
    const calls: UpdateWebhookContainerInput[] = [];
    const useCase = new UpdateAccountWebhookContainer({
      webhookContainerAdmin: fakeAdmin(container, calls),
    });

    await useCase.execute({ actingRole: "admin", ...baseInput, fullSyncEnabled: true, clearSigningSecret: true });

    expect(calls).toEqual([{ ...baseInput, fullSyncEnabled: true, clearSigningSecret: true }]);
  });
});
