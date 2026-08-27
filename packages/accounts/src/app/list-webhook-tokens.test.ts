// Unit test for ListWebhookTokens (rule-testing rule 4 — faked
// WebhookTokenLister port from @knowhow/identity).

import { describe, expect, it } from "vitest";

import type { WebhookTokenLister, WebhookTokenSummary } from "@knowhow/identity";

import { ForbiddenError } from "../domain/errors.js";
import { ListWebhookTokens } from "./list-webhook-tokens.js";

function fakeLister(
  result: WebhookTokenSummary[],
  calls: Array<{ tenantId: string }> = [],
): WebhookTokenLister {
  return {
    list: async (input: { tenantId: string }) => {
      calls.push(input);
      return result;
    },
  };
}

describe("ListWebhookTokens.execute", () => {
  it("rejects a member acting user", async () => {
    const useCase = new ListWebhookTokens({ webhookTokenLister: fakeLister([]) });

    await expect(useCase.execute({ actingRole: "member", tenantId: "t-1" })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it("delegates to the WebhookTokenLister port for an admin acting user, returning its result verbatim", async () => {
    const expected: WebhookTokenSummary[] = [
      {
        id: "token-1",
        tenantId: "t-1",
        containerId: "container-1",
        status: "active",
        createdAt: "2026-08-05T00:00:00.000Z",
        lastUsedAt: null,
      },
    ];
    const calls: Array<{ tenantId: string }> = [];
    const useCase = new ListWebhookTokens({ webhookTokenLister: fakeLister(expected, calls) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toEqual(expected);
    // Kills an ObjectLiteral mutant that would replace this call's argument
    // object with `{}` — the tenant id must actually flow through to the
    // WebhookTokenLister port.
    expect(calls).toEqual([{ tenantId: "t-1" }]);
  });
});
