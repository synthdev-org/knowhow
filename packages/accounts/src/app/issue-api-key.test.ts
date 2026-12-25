// Unit test for IssueAccountApiKey (rule-testing rule 4 — faked ApiKeyIssuer
// port from @knowhow/identity).

import { describe, expect, it } from "vitest";

import type { ApiKeyIssuer, IssuedApiKey, IssueApiKeyInput } from "@knowhow/identity";

import { ForbiddenError } from "../domain/errors.js";
import { IssueAccountApiKey } from "./issue-api-key.js";

function fakeIssuer(result: IssuedApiKey, calls: IssueApiKeyInput[]): ApiKeyIssuer {
  return {
    issue: async (input: IssueApiKeyInput) => {
      calls.push(input);
      return result;
    },
  };
}

describe("IssueAccountApiKey.execute", () => {
  it("rejects a member acting user before touching the ApiKeyIssuer port", async () => {
    const calls: IssueApiKeyInput[] = [];
    const useCase = new IssueAccountApiKey({
      apiKeyIssuer: fakeIssuer(
        { id: "key-1", token: "raw", tenantId: "t-1", accessLevel: "internal", subject: "svc-a" },
        calls,
      ),
    });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: "t-1", accessLevel: "internal", subject: "svc-a" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("forwards defaultScopes for an admin and counts it; a member is refused before either", async () => {
    const calls: IssueApiKeyInput[] = [];
    const counted: Array<Record<string, string> | undefined> = [];
    const result: IssuedApiKey = { id: "k", token: "t", tenantId: "t-1", accessLevel: "internal", subject: "s" };
    const useCase = new IssueAccountApiKey({ apiKeyIssuer: fakeIssuer(result, calls), defaultScopesIssued: { add: (_v, a) => counted.push(a) } });

    await useCase.execute({ actingRole: "admin", tenantId: "t-1", accessLevel: "internal", subject: "s", defaultScopes: ["project:a"] });
    await useCase.execute({ actingRole: "admin", tenantId: "t-1", accessLevel: "internal", subject: "s" });
    await expect(
      useCase.execute({ actingRole: "member", tenantId: "t-1", accessLevel: "internal", subject: "s", defaultScopes: ["project:a"] }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    expect(calls.map((c) => c.defaultScopes)).toEqual([["project:a"], undefined]);
    expect(counted).toEqual([{ credential: "api_key" }]);
  });

  it("delegates to the ApiKeyIssuer port for an admin acting user, returning its result verbatim", async () => {
    const expected: IssuedApiKey = {
      id: "key-1",
      token: "raw-token",
      tenantId: "t-1",
      accessLevel: "internal",
      subject: "svc-a",
    };
    const calls: IssueApiKeyInput[] = [];
    const useCase = new IssueAccountApiKey({ apiKeyIssuer: fakeIssuer(expected, calls) });

    await expect(
      useCase.execute({ actingRole: "admin", tenantId: "t-1", accessLevel: "internal", subject: "svc-a" }),
    ).resolves.toEqual(expected);
    expect(calls).toEqual([{ tenantId: "t-1", accessLevel: "internal", subject: "svc-a" }]);
  });
});
