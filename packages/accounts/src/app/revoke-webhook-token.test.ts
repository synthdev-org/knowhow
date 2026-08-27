// Unit test for RevokeWebhookToken (rule-testing rule 4 — faked
// WebhookTokenRevoker port from @knowhow/identity).

import { describe, expect, it } from "vitest";

import type { WebhookTokenRevoker } from "@knowhow/identity";

import { ForbiddenError } from "../domain/errors.js";
import { RevokeWebhookToken } from "./revoke-webhook-token.js";

function fakeRevoker(calls: Array<{ tenantId: string; tokenId: string }>): WebhookTokenRevoker {
  return {
    revoke: async (input) => {
      calls.push(input);
    },
  };
}

describe("RevokeWebhookToken.execute", () => {
  it("rejects a member acting user before touching the WebhookTokenRevoker port", async () => {
    const calls: Array<{ tenantId: string; tokenId: string }> = [];
    const useCase = new RevokeWebhookToken({ webhookTokenRevoker: fakeRevoker(calls) });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: "t-1", tokenId: "token-1" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("delegates to the WebhookTokenRevoker port for an admin acting user", async () => {
    const calls: Array<{ tenantId: string; tokenId: string }> = [];
    const useCase = new RevokeWebhookToken({ webhookTokenRevoker: fakeRevoker(calls) });

    await useCase.execute({ actingRole: "admin", tenantId: "t-1", tokenId: "token-1" });

    expect(calls).toEqual([{ tenantId: "t-1", tokenId: "token-1" }]);
  });
});
