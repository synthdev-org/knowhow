// Unit test for the IssueApiKey use case (rule-testing rule 4 — faked
// ApiKeyIssuer port, never a real adapter).

import { describe, expect, it } from "vitest";

import { IssueApiKey } from "./issue-api-key.js";
import type { ApiKeyIssuer, IssuedApiKey, IssueApiKeyInput } from "../domain/api-key-issuer.js";

function fakeIssuer(result: IssuedApiKey): ApiKeyIssuer {
  return {
    issue: async (_input: IssueApiKeyInput) => result,
  };
}

describe("IssueApiKey.execute", () => {
  it("delegates to the ApiKeyIssuer port and returns its result verbatim, including the raw token", async () => {
    const expected: IssuedApiKey = {
      id: "key-1",
      token: "raw-token-value",
      tenantId: "t-1",
      accessLevel: "internal",
      subject: "svc-a",
    };
    const useCase = new IssueApiKey({ apiKeyIssuer: fakeIssuer(expected) });

    await expect(
      useCase.execute({ tenantId: "t-1", accessLevel: "internal", subject: "svc-a" }),
    ).resolves.toEqual(expected);
  });
});
