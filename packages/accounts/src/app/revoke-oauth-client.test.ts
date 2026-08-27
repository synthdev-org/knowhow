// Unit test for RevokeAccountOAuthClient (rule-testing rule 4 — faked
// OAuthClientRevoker port from @knowhow/identity).

import { describe, expect, it } from "vitest";

import type { OAuthClientRevoker } from "@knowhow/identity";

import { ForbiddenError } from "../domain/errors.js";
import { RevokeAccountOAuthClient } from "./revoke-oauth-client.js";

function fakeRevoker(calls: Array<{ tenantId: string; id: string }>): OAuthClientRevoker {
  return {
    revoke: async (input) => {
      calls.push(input);
    },
  };
}

describe("RevokeAccountOAuthClient.execute", () => {
  it("rejects a member acting user before touching the OAuthClientRevoker port", async () => {
    const calls: Array<{ tenantId: string; id: string }> = [];
    const useCase = new RevokeAccountOAuthClient({ oauthClientRevoker: fakeRevoker(calls) });

    await expect(useCase.execute({ actingRole: "member", tenantId: "t-1", id: "record-1" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("delegates to the OAuthClientRevoker port for an admin acting user", async () => {
    const calls: Array<{ tenantId: string; id: string }> = [];
    const useCase = new RevokeAccountOAuthClient({ oauthClientRevoker: fakeRevoker(calls) });

    await useCase.execute({ actingRole: "admin", tenantId: "t-1", id: "record-1" });

    expect(calls).toEqual([{ tenantId: "t-1", id: "record-1" }]);
  });

  it("is idempotent by delegation — revoking twice succeeds both times, no error", async () => {
    const calls: Array<{ tenantId: string; id: string }> = [];
    const useCase = new RevokeAccountOAuthClient({ oauthClientRevoker: fakeRevoker(calls) });

    await useCase.execute({ actingRole: "admin", tenantId: "t-1", id: "record-1" });
    await useCase.execute({ actingRole: "admin", tenantId: "t-1", id: "record-1" });

    expect(calls).toEqual([{ tenantId: "t-1", id: "record-1" }, { tenantId: "t-1", id: "record-1" }]);
  });
});
