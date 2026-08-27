// Unit test for ListAccountApiKeys (rule-testing rule 4 — faked ApiKeyLister
// port from @knowhow/identity).

import { describe, expect, it } from "vitest";

import type { ApiKeyLister, ApiKeySummary } from "@knowhow/identity";

import { ForbiddenError } from "../domain/errors.js";
import { ListAccountApiKeys } from "./list-api-keys.js";

function fakeLister(
  result: ApiKeySummary[],
  calls: Array<{ tenantId: string }> = [],
): ApiKeyLister {
  return {
    list: async (input: { tenantId: string }) => {
      calls.push(input);
      return result;
    },
  };
}

describe("ListAccountApiKeys.execute", () => {
  it("rejects a member acting user", async () => {
    const useCase = new ListAccountApiKeys({ apiKeyLister: fakeLister([]) });

    await expect(useCase.execute({ actingRole: "member", tenantId: "t-1" })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it("delegates to the ApiKeyLister port for an admin acting user, returning its result verbatim", async () => {
    const expected: ApiKeySummary[] = [
      {
        id: "key-1",
        tenantId: "t-1",
        accessLevel: "internal",
        subject: "svc-a",
        status: "active",
        createdAt: "2026-07-27T00:00:00.000Z",
        lastUsedAt: null,
      },
    ];
    const calls: Array<{ tenantId: string }> = [];
    const useCase = new ListAccountApiKeys({ apiKeyLister: fakeLister(expected, calls) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toEqual(expected);
    // Kills an ObjectLiteral mutant that would replace this call's argument
    // object with `{}` — the tenant id must actually flow through to the
    // ApiKeyLister port.
    expect(calls).toEqual([{ tenantId: "t-1" }]);
  });
});
