// Unit test for ListAccountOAuthClients (rule-testing rule 4 — faked
// OAuthClientLister port from @knowhow/identity).

import { describe, expect, it } from "vitest";

import type { OAuthClientLister, OAuthClientRecord } from "@knowhow/identity";

import { ForbiddenError } from "../domain/errors.js";
import { ListAccountOAuthClients } from "./list-oauth-clients.js";

function fakeLister(result: OAuthClientRecord[], calls: Array<{ tenantId: string }> = []): OAuthClientLister {
  return {
    list: async (input: { tenantId: string }) => {
      calls.push(input);
      return result;
    },
  };
}

describe("ListAccountOAuthClients.execute", () => {
  it("rejects a member acting user", async () => {
    const useCase = new ListAccountOAuthClients({ oauthClientLister: fakeLister([]) });

    await expect(useCase.execute({ actingRole: "member", tenantId: "t-1" })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("delegates to the OAuthClientLister port for an admin acting user, returning its result verbatim", async () => {
    const expected: OAuthClientRecord[] = [
      {
        id: "record-1",
        tenantId: "t-1",
        issuer: "https://idp.example.com",
        clientId: "client-abc",
        accessLevel: "internal",
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const calls: Array<{ tenantId: string }> = [];
    const useCase = new ListAccountOAuthClients({ oauthClientLister: fakeLister(expected, calls) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toEqual(expected);
    // Kills an ObjectLiteral mutant that would replace this call's argument
    // object with `{}` — the tenant id must actually flow through to the
    // OAuthClientLister port.
    expect(calls).toEqual([{ tenantId: "t-1" }]);
  });
});
