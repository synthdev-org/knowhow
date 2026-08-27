// Unit test for IssueWebhookToken (rule-testing rule 4 — faked
// WebhookTokenIssuer port from @knowhow/identity).

import { describe, expect, it } from "vitest";

import type { IssuedWebhookToken, IssueWebhookTokenInput, WebhookTokenIssuer } from "@knowhow/identity";

import { ForbiddenError } from "../domain/errors.js";
import { IssueWebhookToken } from "./issue-webhook-token.js";

function fakeIssuer(result: IssuedWebhookToken, calls: IssueWebhookTokenInput[]): WebhookTokenIssuer {
  return {
    issue: async (input: IssueWebhookTokenInput) => {
      calls.push(input);
      return result;
    },
  };
}

describe("IssueWebhookToken.execute", () => {
  it("rejects a member acting user before touching the WebhookTokenIssuer port", async () => {
    const calls: IssueWebhookTokenInput[] = [];
    const useCase = new IssueWebhookToken({
      webhookTokenIssuer: fakeIssuer(
        { id: "token-1", token: "raw", tenantId: "t-1", containerId: "container-1" },
        calls,
      ),
    });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: "t-1", containerId: "container-1" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("delegates to the WebhookTokenIssuer port for an admin acting user, returning its result verbatim", async () => {
    const expected: IssuedWebhookToken = {
      id: "token-1",
      token: "raw-token",
      tenantId: "t-1",
      containerId: "container-1",
    };
    const calls: IssueWebhookTokenInput[] = [];
    const useCase = new IssueWebhookToken({ webhookTokenIssuer: fakeIssuer(expected, calls) });

    await expect(
      useCase.execute({ actingRole: "admin", tenantId: "t-1", containerId: "container-1" }),
    ).resolves.toEqual(expected);
    expect(calls).toEqual([{ tenantId: "t-1", containerId: "container-1" }]);
  });
});
