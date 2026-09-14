// Unit test for UpdateOidcConfig (rule-testing rule 4 — fakes/mocks only at
// ports). Refactored per plan-knowhow-phase-3.md Phase 2: this use case now
// depends on the `SsoProvider` port instead of
// `OidcConfigRepository`/`OidcClient`/`ClientSecretCipher` directly, so the
// fakes below fake that port's single method this use case calls
// (`update`), not the old collaborators. Every BEHAVIORAL assertion these
// tests encoded before the refactor is preserved: the same authorize-then-
// delegate shape (CASL check first, unchanged), and the same external
// return values/thrown-error types for the same scenarios — covering R3's
// "UpdateOidcConfig succeeds any number of times" acceptance criterion, R4's
// discovery-validation rejection, R6's CASL split, and R11's enforcement
// guard (both branches). A new test (below) covers this refactor's own new
// concern: a bounded-timeout / misbehaving `SsoProvider` call degrading to a
// typed failure rather than hanging or propagating an unhandled rejection.

import { describe, expect, it, vi } from "vitest";

import { ForbiddenError, OidcConfigNotFoundError, OidcDiscoveryError, SsoEnforcementNotAllowedError } from "../domain/errors.js";
import { DEFAULT_SSO_PROVIDER_TIMEOUT_MS, SsoProviderUnavailableError, UpdateOidcConfig } from "./update-oidc-config.js";

import type { LicenseStatus, LicenseStatusProvider } from "@knowhow/licensing";
import type { SsoConfigResult, SsoOidcConfig, SsoProvider, UpdateSsoOidcInput } from "@knowhow/tier1-ports";

const config: SsoOidcConfig = {
  id: "oidc-1",
  tenantId: "t-1",
  issuer: "https://idp.example.com",
  clientId: "client-def",
  allowedEmailDomain: "acme.com",
  ssoEnforced: false,
  status: "active",
  hasBeenUsedSuccessfully: false,
  createdAt: "2026-08-10T00:00:00.000Z",
  updatedAt: "2026-08-11T00:00:00.000Z",
};

function fakeSsoProvider(
  result: SsoConfigResult | ((input: UpdateSsoOidcInput) => SsoConfigResult),
  calls: UpdateSsoOidcInput[] = [],
): Pick<SsoProvider, "update"> {
  return {
    update: async (input: UpdateSsoOidcInput) => {
      calls.push(input);
      return typeof result === "function" ? result(input) : result;
    },
  };
}

const baseInput = {
  tenantId: "t-1",
  issuer: "https://idp.example.com",
  clientId: "client-def",
  clientSecret: "new-secret",
  allowedEmailDomain: "acme.com",
};

describe("UpdateOidcConfig.execute", () => {
  it("rejects a member acting user before calling ssoProvider.update()", async () => {
    const updateCalls: UpdateSsoOidcInput[] = [];
    const useCase = new UpdateOidcConfig({
      ssoProvider: fakeSsoProvider({ ok: true, config }, updateCalls),
    });

    await expect(useCase.execute({ actingRole: "member", ...baseInput })).rejects.toBeInstanceOf(ForbiddenError);
    expect(updateCalls).toEqual([]);
  });

  it("R4: rejects with a typed OidcDiscoveryError, carrying the port's detail as the reason, when ssoProvider.update() reports discovery_failed", async () => {
    const useCase = new UpdateOidcConfig({
      ssoProvider: fakeSsoProvider({ ok: false, reason: "discovery_failed", detail: "endpoint_mismatch" }),
    });

    const error = await useCase.execute({ actingRole: "admin", ...baseInput }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OidcDiscoveryError);
    expect((error as OidcDiscoveryError).reason).toBe("endpoint_mismatch");
  });

  it("propagates OidcConfigNotFoundError when ssoProvider.update() reports not_found (no config to update yet)", async () => {
    const useCase = new UpdateOidcConfig({
      ssoProvider: fakeSsoProvider({ ok: false, reason: "not_found" }),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBeInstanceOf(OidcConfigNotFoundError);
  });

  it("succeeds any number of times for an admin, delegating the plaintext secret straight through to ssoProvider.update() each time", async () => {
    const updateCalls: UpdateSsoOidcInput[] = [];
    const useCase = new UpdateOidcConfig({
      ssoProvider: fakeSsoProvider({ ok: true, config }, updateCalls),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toEqual(config);
    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toEqual(config);

    expect(updateCalls).toEqual([
      {
        tenantId: "t-1",
        issuer: "https://idp.example.com",
        clientId: "client-def",
        clientSecret: "new-secret",
        allowedEmailDomain: "acme.com",
        ssoEnforced: undefined,
      },
      {
        tenantId: "t-1",
        issuer: "https://idp.example.com",
        clientId: "client-def",
        clientSecret: "new-secret",
        allowedEmailDomain: "acme.com",
        ssoEnforced: undefined,
      },
    ]);
  });

  describe("R11: the enforcement guard", () => {
    it("rejects ssoEnforced:true with a typed error when ssoProvider.update() reports enforcement_not_allowed (hasBeenUsedSuccessfully false)", async () => {
      const updateCalls: UpdateSsoOidcInput[] = [];
      const useCase = new UpdateOidcConfig({
        ssoProvider: fakeSsoProvider({ ok: false, reason: "enforcement_not_allowed" }, updateCalls),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput, ssoEnforced: true })).rejects.toBeInstanceOf(
        SsoEnforcementNotAllowedError,
      );
      expect(updateCalls).toEqual([{ ...baseInput, ssoEnforced: true }]);
    });

    it("rejects ssoEnforced:true when the tenant has no OIDC config at all", async () => {
      const useCase = new UpdateOidcConfig({
        ssoProvider: fakeSsoProvider({ ok: false, reason: "enforcement_not_allowed" }),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput, ssoEnforced: true })).rejects.toBeInstanceOf(
        SsoEnforcementNotAllowedError,
      );
    });

    it("allows ssoEnforced:true once hasBeenUsedSuccessfully is true, and passes it through to ssoProvider.update()", async () => {
      const updateCalls: UpdateSsoOidcInput[] = [];
      const useCase = new UpdateOidcConfig({
        ssoProvider: fakeSsoProvider({ ok: true, config: { ...config, ssoEnforced: true } }, updateCalls),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput, ssoEnforced: true })).resolves.toMatchObject({
        ssoEnforced: true,
      });
      expect(updateCalls[0]?.ssoEnforced).toBe(true);
    });

    it("allows ssoEnforced:false unconditionally (disabling enforcement is never guarded)", async () => {
      const updateCalls: UpdateSsoOidcInput[] = [];
      const useCase = new UpdateOidcConfig({
        ssoProvider: fakeSsoProvider({ ok: true, config }, updateCalls),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput, ssoEnforced: false })).resolves.toEqual(config);
      expect(updateCalls[0]?.ssoEnforced).toBe(false);
    });

    it("omitting ssoEnforced leaves it undefined on the ssoProvider.update() call (preserves the stored value)", async () => {
      const updateCalls: UpdateSsoOidcInput[] = [];
      const useCase = new UpdateOidcConfig({
        ssoProvider: fakeSsoProvider({ ok: true, config }, updateCalls),
      });

      await useCase.execute({ actingRole: "admin", ...baseInput });
      expect(updateCalls[0]?.ssoEnforced).toBeUndefined();
    });
  });

  describe("bounded timeout / misbehaving ssoProvider (Design principle 6 — must degrade, never hang or throw an unhandled rejection)", () => {
    it("degrades a hanging ssoProvider.update() call to a typed SsoProviderUnavailableError once the bounded timeout elapses", async () => {
      vi.useFakeTimers();
      try {
        const hangingProvider: Pick<SsoProvider, "update"> = {
          update: () => new Promise<SsoConfigResult>(() => {}), // never settles
        };
        const useCase = new UpdateOidcConfig({ ssoProvider: hangingProvider });

        const pending = useCase.execute({ actingRole: "admin", ...baseInput });
        // Attach the rejection assertion before advancing the fake timer so
        // nothing observes an unhandled rejection in the gap between the
        // timeout firing and this test asserting on it.
        const assertion = expect(pending).rejects.toBeInstanceOf(SsoProviderUnavailableError);

        await vi.advanceTimersByTimeAsync(DEFAULT_SSO_PROVIDER_TIMEOUT_MS);

        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it("degrades an ssoProvider.update() call that rejects outright to the same typed SsoProviderUnavailableError, never propagating the raw rejection", async () => {
      const rejectingProvider: Pick<SsoProvider, "update"> = {
        update: () => Promise.reject(new Error("plugin crashed")),
      };
      const useCase = new UpdateOidcConfig({ ssoProvider: rejectingProvider });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBeInstanceOf(SsoProviderUnavailableError);
    });

    it("degrades an ssoProvider.update() call that throws synchronously (never returns a promise at all) to the same typed SsoProviderUnavailableError", async () => {
      const syncThrowingProvider: Pick<SsoProvider, "update"> = {
        update: (): never => {
          throw new Error("plugin exploded synchronously");
        },
      };
      const useCase = new UpdateOidcConfig({ ssoProvider: syncThrowingProvider });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBeInstanceOf(SsoProviderUnavailableError);
    });
  });

  // ADR 0009 Gate 2 "managed" / plan-knowhow-phase-3.md Phase 4 — see
  // configure-oidc.test.ts's identical describe block for the full rationale.
  describe("managed-mode per-tenant license gate (ADR 0009 PL5)", () => {
    function fakeLicenseStatusProvider(status: LicenseStatus): Pick<LicenseStatusProvider, "getStatus"> {
      return { getStatus: async () => status };
    }

    it("denies BEFORE calling ssoProvider.update() when the tenant's license is disabled", async () => {
      const updateCalls: UpdateSsoOidcInput[] = [];
      const useCase = new UpdateOidcConfig({
        ssoProvider: fakeSsoProvider({ ok: true, config }, updateCalls),
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "disabled", reason: "subscription_lapsed", notValidSince: new Date() }),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBeInstanceOf(SsoProviderUnavailableError);
      expect(updateCalls).toEqual([]);
    });

    it("delegates through to ssoProvider.update() as normal when the tenant's license is valid", async () => {
      const updateCalls: UpdateSsoOidcInput[] = [];
      const useCase = new UpdateOidcConfig({
        ssoProvider: fakeSsoProvider({ ok: true, config }, updateCalls),
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toEqual(config);
      expect(updateCalls).toHaveLength(1);
    });
  });
});
