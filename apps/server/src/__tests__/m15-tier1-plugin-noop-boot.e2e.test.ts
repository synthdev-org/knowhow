// M15 — docs/adr/0009-tier1-plugin-loading-mechanism.md's own "no-op
// default" acceptance criterion, PL10 scenario 1: "apps/server MUST
// complete its boot sequence ... and serve password-only login ...
// [when] `@knowhow/enterprise` is absent from `node_modules`." Moved
// forward from Phase 5 into Phase 4 (plan-knowhow-phase-3.md's own Tests
// section for this phase — "it needs no real `@knowhow/enterprise` build to
// verify") since this repo genuinely never has `@knowhow/enterprise`
// installed at all (PL1/PL2 — it is never a workspace/package.json
// dependency of the public `knowhow` repo), so scenario 1 is exercisable
// here and now, unlike scenarios 2-4 (PL10's other three no-op-default
// cases), which need a real license/`-enterprise` build and stay in Phase 5.
//
// Drives ONLY `resolveLoginMethod` over a real HTTP round trip
// (rule-testing rule 8 — public entry point only), mirroring the deleted
// m9-sso-login.e2e.test.ts's own "hand-assemble accounts/'s real HTTP
// transport, drive it via real `fetch` against a real TCP socket" shape —
// the established precedent for exercising exactly this login-method
// endpoint end-to-end in this repo. Every OTHER `AccountsServerDeps` use
// case is an inert stub (never exercised by this scenario) — this test's
// entire subject is the Gate 1/Gate 2 wiring `resolveTier1SsoProvider`
// performs and what `SsoProvider` ends up wired behind `/login-method`, not
// the rest of accounts/'s surface.
//
// Deliberately uses the REAL `import("@knowhow/enterprise")`
// (`resolveTier1SsoProvider` called WITHOUT `importEnterpriseModule` —
// main.ts's own real composition-root call shape) — no fake module
// resolution anywhere in this file. `@knowhow/enterprise` is never a
// dependency of this repo (PL1/PL2), so Node's own module resolution fails
// exactly as it would in a real self-hosted-free or managed-without-the-
// -enterprise-image boot. No real Postgres needed: `NoOpSsoProvider`
// performs no I/O, and the composition-root's own `Gate 2` self-hosted
// check is never reached (Gate 1 already resolves to "absent" first) — this
// test's own `licenseStatusProvider` fake asserts it is never even called.

import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccountsServer, ResolveLoginMethod, type AccountsServerDeps } from "@knowhow/accounts";

// The real, non-test-only export under acceptance-criterion test here —
// deep-imported from main.ts (a composition root, not a `packages/*`
// module barrel — architecture rule 14 governs packages, not apps/server's
// own file) exactly the way apps/server/src/__tests__/main.test.ts already
// imports `mainModule`'s other exported composition-root helpers.
import { resolveTier1SsoProvider } from "../main.js";

describe("M15 tier1-plugin no-op boot — @knowhow/enterprise absent (ADR 0009 PL10 scenario 1)", () => {
  let accountsServer: { server: import("node:http").Server; close: () => Promise<void> };
  let baseURL: URL;

  beforeAll(async () => {
    // Real (unfaked) — Node's own module resolution against THIS repo's
    // actual node_modules, which never contains `@knowhow/enterprise`
    // (PL1/PL2). A getStatus call here would be a bug (Gate 1 must fail
    // first) — asserted via `getStatusCalls` below.
    const getStatusCalls: string[] = [];
    const loadTotalCalls: Array<[number, Record<string, string> | undefined]> = [];

    const ssoProvider = await resolveTier1SsoProvider({
      tier1PluginEnabled: true,
      isManagedMode: false,
      licenseStatusProvider: {
        getStatus: async (tenantId: string) => {
          getStatusCalls.push(tenantId);
          throw new Error("resolveTier1SsoProvider must not reach Gate 2 when Gate 1's import already resolved to absent");
        },
      },
      loadTotalCounter: { add: (value, attributes) => loadTotalCalls.push([value, attributes as Record<string, string> | undefined]) },
    });

    expect(getStatusCalls).toEqual([]);
    expect(loadTotalCalls).toEqual([[1, { outcome: "absent" }]]);

    const resolveLoginMethod = new ResolveLoginMethod({ ssoProvider });

    function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
      return {
        execute: async () => {
          throw new Error(`not exercised by this test: ${label}`);
        },
      };
    }

    const deps: AccountsServerDeps = {
      registerAccount: unexercisedUseCase("registerAccount"),
      login: unexercisedUseCase("login"),
      logout: unexercisedUseCase("logout"),
      resolveSession: unexercisedUseCase("resolveSession"),
      inviteMember: unexercisedUseCase("inviteMember"),
      acceptInvitation: unexercisedUseCase("acceptInvitation"),
      listMembers: unexercisedUseCase("listMembers"),
      changeRole: unexercisedUseCase("changeRole"),
      removeMember: unexercisedUseCase("removeMember"),
      revokeInvitation: unexercisedUseCase("revokeInvitation"),
      requestPasswordReset: unexercisedUseCase("requestPasswordReset"),
      resetPassword: unexercisedUseCase("resetPassword"),
      issueAccountApiKey: unexercisedUseCase("issueAccountApiKey"),
      listAccountApiKeys: unexercisedUseCase("listAccountApiKeys"),
      revokeAccountApiKey: unexercisedUseCase("revokeAccountApiKey"),
      registerAccountOAuthClient: unexercisedUseCase("registerAccountOAuthClient"),
      listAccountOAuthClients: unexercisedUseCase("listAccountOAuthClients"),
      revokeAccountOAuthClient: unexercisedUseCase("revokeAccountOAuthClient"),
      createAccountWebhookContainer: unexercisedUseCase("createAccountWebhookContainer"),
      updateAccountWebhookContainer: unexercisedUseCase("updateAccountWebhookContainer"),
      disableAccountWebhookContainer: unexercisedUseCase("disableAccountWebhookContainer"),
      issueAccountWebhookToken: unexercisedUseCase("issueAccountWebhookToken"),
      listAccountWebhookTokens: unexercisedUseCase("listAccountWebhookTokens"),
      revokeAccountWebhookToken: unexercisedUseCase("revokeAccountWebhookToken"),
      getAccountWebhookContainerHealth: unexercisedUseCase("getAccountWebhookContainerHealth"),
      getLicenseStatus: unexercisedUseCase("getLicenseStatus"),
      licenseStatusProvider: { getStatus: async () => ({ state: "valid" }) },
      listConflicts: unexercisedUseCase("listConflicts"),
      dismissConflict: unexercisedUseCase("dismissConflict"),
      revertResolution: unexercisedUseCase("revertResolution"),
      getConnectorHealth: unexercisedUseCase("getConnectorHealth"),
      getWebhookHealth: unexercisedUseCase("getWebhookHealth"),
      getEnrichmentLayerConfig: unexercisedUseCase("getEnrichmentLayerConfig"),
      updateEnrichmentLayerConfig: unexercisedUseCase("updateEnrichmentLayerConfig"),
      getConfluencePageReport: unexercisedUseCase("getConfluencePageReport"),
      retryAccountConnectorSync: unexercisedUseCase("retryAccountConnectorSync"),
      clearAccountConnectorQuarantine: unexercisedUseCase("clearAccountConnectorQuarantine"),
      redeliverAccountParkedEvents: unexercisedUseCase("redeliverAccountParkedEvents"),
      getLlmUsageSummary: unexercisedUseCase("getLlmUsageSummary"),
      getLlmTotalCost: unexercisedUseCase("getLlmTotalCost"),
      listLlmUsageEntries: unexercisedUseCase("listLlmUsageEntries"),
      exportLlmUsageCsv: { execute: async function* () { throw new Error("not exercised by this test: exportLlmUsageCsv"); } },
      // No configureOidc/updateOidcConfig/disableOidc/getOidcConfig —
      // deliberately absent (`AccountsServerDeps`'s own optional-quartet
      // shape), same as when `ACCOUNTS_SSO_ENABLED=false`; irrelevant to
      // this scenario, which only exercises `resolveLoginMethod`.
      resolveLoginMethod,
      publicSignupEnabled: true,
      sessionTtlMs: 3_600_000,
      trustedProxyHops: 0,
    };

    accountsServer = createAccountsServer(deps, { readinessCheck: () => Promise.resolve(true) });
    await new Promise<void>((resolve) => accountsServer.server.listen(0, "127.0.0.1", resolve));
    const address = accountsServer.server.address() as AddressInfo;
    baseURL = new URL(`http://127.0.0.1:${address.port}/`);
  });

  afterAll(async () => {
    await accountsServer.close();
  });

  it("boots and serves {method:'password'} for any email, over a real HTTP round trip, when @knowhow/enterprise is absent from node_modules", async () => {
    const response = await fetch(new URL(`/api/accounts/login-method?email=${encodeURIComponent("anyone@example.com")}`, baseURL));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ method: "password" });
  });

  it("readiness check passes (the process completed its boot sequence, PL10's own 'process starts, health check passes' bar)", async () => {
    const response = await fetch(new URL("/ready", baseURL));
    expect(response.status).toBe(200);
  });
});
