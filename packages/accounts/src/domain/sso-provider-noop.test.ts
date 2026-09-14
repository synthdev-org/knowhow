// Unit test for NoOpSsoProvider (rule-testing rule 3 — table-driven, one case per row of
// spec-tier1-sso-extraction-port.md's "No-op default" table, EP8). No I/O, no port to fake —
// every method must resolve to its documented fail-closed value and never throw.

import { describe, expect, it } from "vitest";

import { NoOpSsoProvider } from "./sso-provider-noop.js";

describe("NoOpSsoProvider", () => {
  const provider = new NoOpSsoProvider();

  it.each([
    {
      method: "resolveLoginMethod",
      invoke: () => provider.resolveLoginMethod({ email: "member@example.com" }),
      expected: { method: "password" },
    },
    {
      method: "isSsoEnforced",
      invoke: () => provider.isSsoEnforced("tenant-1"),
      expected: false,
    },
    {
      method: "completeLogin",
      invoke: () =>
        provider.completeLogin({ state: "state-1", authorizationCode: "code-1", redirectUri: "https://app.example.com/callback" }),
      expected: { ok: false, reason: "idp_unavailable" },
    },
    {
      method: "linkProvisionedUser",
      invoke: () => provider.linkProvisionedUser({ tenantId: "tenant-1", userId: "user-1", subject: "subject-1" }),
      expected: { ok: false, reason: "unavailable" },
    },
    {
      method: "configure",
      invoke: () =>
        provider.configure({
          tenantId: "tenant-1",
          issuer: "https://idp.example.com",
          clientId: "client-1",
          clientSecret: "secret-1",
          allowedEmailDomain: "example.com",
        }),
      expected: { ok: false, reason: "unavailable" },
    },
    {
      method: "update",
      invoke: () =>
        provider.update({
          tenantId: "tenant-1",
          issuer: "https://idp.example.com",
          clientId: "client-1",
          clientSecret: "secret-1",
          allowedEmailDomain: "example.com",
          ssoEnforced: true,
        }),
      expected: { ok: false, reason: "unavailable" },
    },
    {
      method: "disable",
      invoke: () => provider.disable("tenant-1"),
      expected: { ok: false, reason: "unavailable" },
    },
    {
      method: "getConfig",
      invoke: () => provider.getConfig("tenant-1"),
      expected: { ok: true, config: null },
    },
  ])("$method always resolves to the spec's fail-closed default", async ({ invoke, expected }) => {
    await expect(invoke()).resolves.toEqual(expected);
  });
});
