// M16 — docs/adr/0009-tier1-plugin-loading-mechanism.md's own "no-op
// default" acceptance criterion, PL10 scenarios 2-4 (scenario 1,
// `@knowhow/enterprise` absent, is Phase 4's own
// m15-tier1-plugin-noop-boot.e2e.test.ts — not re-tested here per
// plan-knowhow-phase-3.md Phase 5's own instruction). All three drive a real
// `apps/server` HTTP boot exactly like m15 does: `resolveTier1SsoProvider`
// (main.ts's exported Gate 1/Gate 2 composition-root helper) called for
// real, its result wired into a real `createAccountsServer`, driven ONLY via
// real `fetch` against a real TCP socket (rule-testing rule 8).
//
// Layer choice for scenario 2 ("present, no valid license"): this file fakes
// `licenseStatusProvider.getStatus` (Gate 2's self-hosted boot-time check),
// NOT a deep "broken factory" fake. Both are legitimate "no valid license"
// entry points per the task brief, but only the license-status layer
// exercises `resolveTier1SsoProvider`'s OWN Gate 2 logic
// (`decideLicenseGateOutcome`) — which is what this composition-root-level
// suite exists to prove. A fake factory that internally decides "no license"
// would only prove the FAKE behaves correctly, not real code; `knowhow-
// enterprise`'s own `createTier1SsoProvider`/`LicenseGatedSsoProvider` unit
// tests (PL6, defense-in-depth) already cover that second, independent
// license-verification layer — re-faking it here would duplicate that
// coverage at the wrong level, not add new coverage.
//
// No real Postgres needed for any of these three scenarios: `NoOpSsoProvider`
// performs no I/O (scenarios 2 and 4), and scenario 3's broken factory throws
// before any I/O is attempted — mirrors m15's own "no real Postgres needed"
// reasoning exactly.

import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccountsServer, ResolveLoginMethod, type AccountsServerDeps } from "@knowhow/accounts";
import type { LicenseStatus } from "@knowhow/licensing";
import type { SsoProvider } from "@knowhow/tier1-ports";

// Deep-imported from main.ts (a composition root, not a `packages/*` module
// barrel — architecture rule 14 governs packages, not apps/server's own
// file), exactly like m15's own import of the same symbol.
import { resolveTier1SsoProvider, type EnterpriseModuleShape } from "../main.js";

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

/** Builds the SAME `AccountsServerDeps` shape m15 does — every use case
 *  other than `resolveLoginMethod` is an inert stub, since this suite's
 *  entire subject (like m15's) is what `SsoProvider` ends up wired behind
 *  `/login-method`, not the rest of accounts/'s surface. */
function buildAccountsServerDeps(ssoProvider: SsoProvider): AccountsServerDeps {
  const resolveLoginMethod = new ResolveLoginMethod({ ssoProvider });
  return {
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
    licenseStatusProvider: { getStatus: async () => ({ state: "valid" }) as LicenseStatus },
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
    resolveLoginMethod,
    publicSignupEnabled: true,
    sessionTtlMs: 3_600_000,
    trustedProxyHops: 0,
  };
}

async function bootAccountsServer(ssoProvider: SsoProvider): Promise<{ close: () => Promise<void>; baseURL: URL }> {
  const deps = buildAccountsServerDeps(ssoProvider);
  const { server, close } = createAccountsServer(deps, { readinessCheck: () => Promise.resolve(true) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { close, baseURL: new URL(`http://127.0.0.1:${address.port}/`) };
}

async function assertBootsPasswordOnly(baseURL: URL): Promise<void> {
  const response = await fetch(new URL(`/api/accounts/login-method?email=${encodeURIComponent("anyone@example.com")}`, baseURL));
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ method: "password" });

  const ready = await fetch(new URL("/ready", baseURL));
  expect(ready.status).toBe(200);
}

describe("M16 tier1-plugin no-op boot — PL10 scenarios 2-4 (ADR 0009)", () => {
  describe("Scenario 2 — @knowhow/enterprise present, self-hosted deployment has no valid Tier 1 license (Gate 2 self-hosted)", () => {
    let close: () => Promise<void>;
    let baseURL: URL;
    let factoryCalls: number;
    let loadTotalCalls: Array<[number, Record<string, string> | undefined]>;

    beforeAll(async () => {
      factoryCalls = 0;
      loadTotalCalls = [];

      // A module that WOULD resolve/construct successfully — proving Gate 2
      // (not a broken module) is what stops activation here.
      const fakeEnterpriseModule: EnterpriseModuleShape = {
        createTier1SsoProvider: () => {
          factoryCalls += 1;
          throw new Error("must never be called — Gate 2 must reject before Gate 1's factory is ever invoked");
        },
      };

      const ssoProvider = await resolveTier1SsoProvider({
        tier1PluginEnabled: true,
        isManagedMode: false,
        licenseStatusProvider: {
          // Self-hosted Gate 2's own boot-time check — a confirmed
          // `disabled` status (not a warning, not a thrown error), the
          // deployment-wide "no valid license" entry point named in this
          // file's header comment.
          getStatus: async () => ({ state: "disabled", reason: "not_installed", notValidSince: new Date(0) }) as LicenseStatus,
        },
        loadTotalCounter: { add: (value, attributes) => loadTotalCalls.push([value, attributes as Record<string, string> | undefined]) },
        importEnterpriseModule: async () => fakeEnterpriseModule,
      });

      expect(factoryCalls).toBe(0);
      expect(loadTotalCalls).toEqual([[1, { outcome: "absent" }]]);

      ({ close, baseURL } = await bootAccountsServer(ssoProvider));
    });

    afterAll(async () => {
      await close();
    });

    it("boots successfully and serves {method:'password'} for any email — no crash", async () => {
      await assertBootsPasswordOnly(baseURL);
    });
  });

  describe("Scenario 3 — @knowhow/enterprise present, license valid, but the module throws during construction (load_failed)", () => {
    let close: () => Promise<void>;
    let baseURL: URL;
    let loadTotalCalls: Array<[number, Record<string, string> | undefined]>;
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
    // Snapshotted in beforeAll: Vitest 5 clears mock call history before every
    // test (clearMocks defaults to true), so the spy's own history is empty by
    // the time an `it` runs.
    let loggedErrors: unknown[][];

    beforeAll(async () => {
      loadTotalCalls = [];
      consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const brokenEnterpriseModule: EnterpriseModuleShape = {
        createTier1SsoProvider: () => {
          // Simulates the module's own real internal check throwing during
          // construction (a stale build, a missing native dependency, an
          // internal invariant violation) — the ONE operator-actionable
          // outcome PL9 exists for.
          throw new Error("simulated construction failure — must never leak into console.error's payload");
        },
      };

      const ssoProvider = await resolveTier1SsoProvider({
        tier1PluginEnabled: true,
        isManagedMode: false,
        licenseStatusProvider: {
          getStatus: async () => ({ state: "valid" }) as LicenseStatus,
        },
        loadTotalCounter: { add: (value, attributes) => loadTotalCalls.push([value, attributes as Record<string, string> | undefined]) },
        importEnterpriseModule: async () => brokenEnterpriseModule,
      });

      expect(loadTotalCalls).toEqual([[1, { outcome: "load_failed" }]]);

      ({ close, baseURL } = await bootAccountsServer(ssoProvider));
      loggedErrors = consoleErrorSpy.mock.calls.map((call: unknown[]) => [...call]);
    });

    afterAll(async () => {
      await close();
      consoleErrorSpy.mockRestore();
    });

    it("boots successfully and serves {method:'password'} for any email — no crash", async () => {
      await assertBootsPasswordOnly(baseURL);
    });

    it("fires tier1_plugin_load_total{outcome=\"load_failed\"} exactly once (PL9's own acceptance criterion)", () => {
      expect(loadTotalCalls).toEqual([[1, { outcome: "load_failed" }]]);
    });

    it("logs a structured console.error carrying only {reason, imageVariant} — never registry/license material", () => {
      expect(loggedErrors).toHaveLength(1);
      const [message, payload] = loggedErrors[0] as [string, Record<string, unknown>];
      expect(message).toBe("tier1-plugin: failed to load @knowhow/enterprise");
      expect(Object.keys(payload).sort()).toEqual(["imageVariant", "reason"]);
      expect(payload.reason).toBe("simulated construction failure — must never leak into console.error's payload");
      expect(payload.imageVariant).toBe("self-hosted");
      // No registry token, license token, or OIDC encryption key material —
      // there is none in this deps object to begin with, but assert the
      // payload's own JSON never grows a third key regardless.
      expect(JSON.stringify(payload)).not.toMatch(/token|license|key/i);
    });
  });

  describe("Scenario 4 — TIER1_PLUGIN_ENABLED=false, with a present-and-would-otherwise-succeed module + a valid license (PL11)", () => {
    let close: () => Promise<void>;
    let baseURL: URL;
    let loadTotalCalls: Array<[number, Record<string, string> | undefined]>;
    let getStatusCalls: string[];
    let importCalls: number;

    beforeAll(async () => {
      loadTotalCalls = [];
      getStatusCalls = [];
      importCalls = 0;

      const wouldSucceedModule: EnterpriseModuleShape = {
        createTier1SsoProvider: () => {
          throw new Error("must never be called — TIER1_PLUGIN_ENABLED=false must stop this before Gate 1's import is even attempted");
        },
      };

      const ssoProvider = await resolveTier1SsoProvider({
        tier1PluginEnabled: false,
        isManagedMode: false,
        licenseStatusProvider: {
          getStatus: async (tenantId: string) => {
            getStatusCalls.push(tenantId);
            return { state: "valid" } as LicenseStatus;
          },
        },
        loadTotalCounter: { add: (value, attributes) => loadTotalCalls.push([value, attributes as Record<string, string> | undefined]) },
        importEnterpriseModule: async () => {
          importCalls += 1;
          return wouldSucceedModule;
        },
      });

      expect(importCalls).toBe(0);
      expect(getStatusCalls).toEqual([]);
      expect(loadTotalCalls).toEqual([[1, { outcome: "absent" }]]);

      ({ close, baseURL } = await bootAccountsServer(ssoProvider));
    });

    afterAll(async () => {
      await close();
    });

    it("never even attempts Gate 1's import() (PL11)", () => {
      expect(importCalls).toBe(0);
      expect(getStatusCalls).toEqual([]);
    });

    it("records outcome=\"absent\"", () => {
      expect(loadTotalCalls).toEqual([[1, { outcome: "absent" }]]);
    });

    it("boots successfully and serves {method:'password'} for any email — no crash", async () => {
      await assertBootsPasswordOnly(baseURL);
    });
  });
});
