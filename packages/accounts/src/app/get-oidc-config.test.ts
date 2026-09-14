// Unit test for GetOidcConfig (rule-testing rule 4 — ports faked at the
// boundary). Covers R6's read/write CASL split (read is open to any active
// member — the ONE oidc-config use case a member can call) and R5 ("the
// client secret is never returned by any read path").
//
// Phase 2 of plan-knowhow-phase-3.md: this use case now delegates to an
// injected `SsoProvider` port instead of `OidcConfigRepository` directly, so
// the fake below fakes `SsoProvider.getConfig` instead of the repository —
// every existing behavioral assertion is preserved unchanged, only the
// faked collaborator moved one level further out. New coverage: a
// misbehaving/timed-out `SsoProvider` must degrade to `null`, never
// propagate an unhandled rejection (Design principle 6 / EP6 / EP7).

import { describe, expect, it, vi } from "vitest";

import type { LicenseStatus, LicenseStatusProvider } from "@knowhow/licensing";
import type { SsoGetConfigResult, SsoOidcConfig, SsoProvider } from "@knowhow/tier1-ports";

import { GetOidcConfig } from "./get-oidc-config.js";

const config: SsoOidcConfig = {
  id: "oidc-1",
  tenantId: "t-1",
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  allowedEmailDomain: "acme.com",
  ssoEnforced: false,
  status: "active",
  hasBeenUsedSuccessfully: false,
  createdAt: "2026-08-10T00:00:00.000Z",
  updatedAt: "2026-08-10T00:00:00.000Z",
};

function fakeSsoProvider(result: SsoGetConfigResult, calls: string[] = []): Pick<SsoProvider, "getConfig"> {
  return {
    getConfig: async (tenantId: string) => {
      calls.push(tenantId);
      return result;
    },
  };
}

describe("GetOidcConfig.execute", () => {
  it("R6: is open to an active member (read, unlike the three mutations)", async () => {
    const useCase = new GetOidcConfig({ ssoProvider: fakeSsoProvider({ ok: true, config }) });

    await expect(useCase.execute({ actingRole: "member", tenantId: "t-1" })).resolves.toEqual(config);
  });

  it("R6: is also open to an admin — read is unconditional across both roles, not admin-restricted", async () => {
    const useCase = new GetOidcConfig({ ssoProvider: fakeSsoProvider({ ok: true, config }) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toEqual(config);
  });

  it("delegates to the ssoProvider, returning null when the tenant has never configured OIDC", async () => {
    const calls: string[] = [];
    const useCase = new GetOidcConfig({ ssoProvider: fakeSsoProvider({ ok: true, config: null }, calls) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toBeNull();
    expect(calls).toEqual(["t-1"]);
  });

  it("delegates to the ssoProvider, returning its result verbatim, and passes the caller's tenantId through unchanged", async () => {
    const calls: string[] = [];
    const useCase = new GetOidcConfig({ ssoProvider: fakeSsoProvider({ ok: true, config }, calls) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toEqual(config);
    expect(calls).toEqual(["t-1"]);
  });

  it("R5: the returned OidcConfig has no field capable of holding the client secret, in any form", async () => {
    const useCase = new GetOidcConfig({ ssoProvider: fakeSsoProvider({ ok: true, config }) });

    const result = await useCase.execute({ actingRole: "admin", tenantId: "t-1" });

    // Primarily a TYPE-level guarantee (domain/oidc-config.ts's `OidcConfig`
    // has no `clientSecret`/`clientSecretCiphertext` field at all — the
    // compiler would reject `result.clientSecret`), reinforced here at
    // runtime as a companion check, mirroring how `ApiKeyIssuer`'s "shown
    // once" read paths are verified: a mutant that widened this use case to
    // leak a secret-shaped field would still be caught even though this
    // repo has no static structural-typing assertion tool wired in.
    expect(result).not.toBeNull();
    const keys = Object.keys(result as NonNullable<typeof result>);
    expect(keys).not.toContain("clientSecret");
    expect(keys).not.toContain("clientSecretCiphertext");
  });

  it("Design principle 6: degrades to null (fail closed), never propagating an unhandled rejection, when the ssoProvider reports itself explicitly unavailable", async () => {
    const useCase = new GetOidcConfig({ ssoProvider: fakeSsoProvider({ ok: false, reason: "unavailable" }) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toBeNull();
  });

  it("EP6/EP7: degrades to null (fail closed), never propagating an unhandled rejection, when the ssoProvider call rejects outright", async () => {
    const useCase = new GetOidcConfig({
      ssoProvider: {
        getConfig: async () => {
          throw new Error("plugin exploded");
        },
      },
    });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toBeNull();
  });

  it("EP6/EP7: degrades to null (fail closed) when the ssoProvider throws synchronously (never returns a promise at all)", async () => {
    const useCase = new GetOidcConfig({
      ssoProvider: {
        getConfig: (): never => {
          throw new Error("plugin exploded synchronously");
        },
      },
    });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toBeNull();
  });

  it("EP6/EP7: degrades to null (fail closed) when the ssoProvider call hangs past the bounded timeout, instead of hanging the caller forever", async () => {
    vi.useFakeTimers();
    try {
      const useCase = new GetOidcConfig({
        ssoProvider: {
          getConfig: () => new Promise<SsoGetConfigResult>(() => {}), // never resolves
        },
      });

      const resultPromise = useCase.execute({ actingRole: "admin", tenantId: "t-1" });
      // Comfortably past the use case's own DEFAULT_SSO_PROVIDER_TIMEOUT_MS
      // (3000ms) without hardcoding/importing that private constant.
      await vi.advanceTimersByTimeAsync(3001);

      await expect(resultPromise).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // ADR 0009 Gate 2 "managed" / plan-knowhow-phase-3.md Phase 4 — see
  // configure-oidc.test.ts's identical describe block for the full rationale.
  describe("managed-mode per-tenant license gate (ADR 0009 PL5)", () => {
    function fakeLicenseStatusProvider(status: LicenseStatus): Pick<LicenseStatusProvider, "getStatus"> {
      return { getStatus: async () => status };
    }

    it("denies BEFORE calling ssoProvider.getConfig() when the tenant's license is disabled, returning null (same fail-closed shape as an unavailable provider)", async () => {
      const calls: string[] = [];
      const useCase = new GetOidcConfig({
        ssoProvider: fakeSsoProvider({ ok: true, config }, calls),
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "disabled", reason: "subscription_lapsed", notValidSince: new Date() }),
      });

      await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toBeNull();
      expect(calls).toEqual([]);
    });

    it("delegates through to ssoProvider.getConfig() as normal when the tenant's license is valid", async () => {
      const calls: string[] = [];
      const useCase = new GetOidcConfig({
        ssoProvider: fakeSsoProvider({ ok: true, config }, calls),
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
      });

      await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toEqual(config);
      expect(calls).toEqual(["t-1"]);
    });
  });
});
