// Unit test for RegisterAccountOAuthClient (rule-testing rule 4 — faked
// OAuthClientRegistrar port from @knowhow/identity).

import { describe, expect, it } from "vitest";

import type { OAuthClientRegistrar, RegisterOAuthClientInput, RegisterOutcome } from "@knowhow/identity";

import { ForbiddenError } from "../domain/errors.js";
import { RegisterAccountOAuthClient } from "./register-oauth-client.js";

const INPUT = {
  actingRole: "admin" as const,
  tenantId: "t-1",
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  accessLevel: "internal" as const,
  proofToken: "a-real-looking-proof-token",
};

function fakeRegistrar(result: RegisterOutcome, calls: RegisterOAuthClientInput[] = []): OAuthClientRegistrar {
  return {
    register: async (input: RegisterOAuthClientInput) => {
      calls.push(input);
      return result;
    },
  };
}

describe("RegisterAccountOAuthClient.execute", () => {
  it("rejects a member acting user before touching the OAuthClientRegistrar port", async () => {
    const calls: RegisterOAuthClientInput[] = [];
    const useCase = new RegisterAccountOAuthClient({
      oauthClientRegistrar: fakeRegistrar(
        { ok: true, record: { id: "x", tenantId: "t-1", issuer: INPUT.issuer, clientId: INPUT.clientId, accessLevel: "internal", status: "active", createdAt: "t", updatedAt: "t" } },
        calls,
      ),
    });

    await expect(useCase.execute({ ...INPUT, actingRole: "member" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("delegates to the OAuthClientRegistrar port for an admin acting user, passing tenantId/issuer/clientId/accessLevel/proofToken through", async () => {
    const calls: RegisterOAuthClientInput[] = [];
    const expected: RegisterOutcome = {
      ok: true,
      record: { id: "record-1", tenantId: "t-1", issuer: INPUT.issuer, clientId: INPUT.clientId, accessLevel: "internal", status: "active", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    };
    const useCase = new RegisterAccountOAuthClient({ oauthClientRegistrar: fakeRegistrar(expected, calls) });

    await expect(useCase.execute(INPUT)).resolves.toEqual(expected);
    expect(calls).toEqual([{ tenantId: "t-1", issuer: INPUT.issuer, clientId: INPUT.clientId, accessLevel: "internal", proofToken: INPUT.proofToken }]);
  });

  // The plan's own "Tests" subsection: a dedicated case proving every
  // distinct typed outcome passes through UN-COLLAPSED — Phase 4's UI needs
  // to show different copy per reason, so a generic "delegates to the port"
  // assertion above isn't enough to prove this on its own.
  it.each<RegisterOutcome>([
    { ok: false, reason: "unreachable" },
    { ok: false, reason: "host_not_allowed" },
    { ok: false, reason: "malformed_document" },
    { ok: false, reason: "proof_token_invalid" },
    { ok: false, reason: "conflict" },
  ])("passes the typed failure outcome $reason through unmangled", async (outcome) => {
    const useCase = new RegisterAccountOAuthClient({ oauthClientRegistrar: fakeRegistrar(outcome) });

    await expect(useCase.execute(INPUT)).resolves.toEqual(outcome);
  });
});
