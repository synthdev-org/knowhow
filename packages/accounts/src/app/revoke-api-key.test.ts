// Unit test for RevokeAccountApiKey (rule-testing rule 4 — faked
// ApiKeyRevoker port from @knowhow/identity).

import { describe, expect, it } from "vitest";

import type { ApiKeyRevoker } from "@knowhow/identity";

import { ForbiddenError } from "../domain/errors.js";
import { RevokeAccountApiKey } from "./revoke-api-key.js";

function fakeRevoker(calls: Array<{ tenantId: string; keyId: string }>): ApiKeyRevoker {
  return {
    revoke: async (input) => {
      calls.push(input);
    },
  };
}

describe("RevokeAccountApiKey.execute", () => {
  it("rejects a member acting user before touching the ApiKeyRevoker port", async () => {
    const calls: Array<{ tenantId: string; keyId: string }> = [];
    const useCase = new RevokeAccountApiKey({ apiKeyRevoker: fakeRevoker(calls) });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: "t-1", keyId: "key-1" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("delegates to the ApiKeyRevoker port for an admin acting user", async () => {
    const calls: Array<{ tenantId: string; keyId: string }> = [];
    const useCase = new RevokeAccountApiKey({ apiKeyRevoker: fakeRevoker(calls) });

    await useCase.execute({ actingRole: "admin", tenantId: "t-1", keyId: "key-1" });

    expect(calls).toEqual([{ tenantId: "t-1", keyId: "key-1" }]);
  });
});
