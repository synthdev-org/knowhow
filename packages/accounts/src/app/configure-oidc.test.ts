// Unit test for ConfigureOidc (rule-testing rule 4 — fakes/mocks only at
// ports). Refactored per plan-knowhow-phase-3.md Phase 2: this use case now
// depends on the `SsoProvider` port instead of
// `OidcConfigRepository`/`OidcClient`/`ClientSecretCipher` directly, so the
// fakes below fake that port's single method this use case calls
// (`configure`), not the old collaborators. Every BEHAVIORAL assertion these
// tests encoded before the refactor is preserved: the same authorize-then-
// delegate shape (CASL check first, unchanged), and the same external
// return values/thrown-error types for the same scenarios — covering R3's
// duplicate-active-config rejection, R4's discovery-validation rejection,
// and R6's CASL split. Client-secret encryption is no longer this file's own
// concern (it now happens inside whatever implementation backs
// `SsoProvider` — spec-tier1-sso-extraction-port.md's own "clientSecret
// crosses as plaintext, encrypted by the callee" contract), so the old
// "encrypts the plaintext client secret" test is replaced by one asserting
// the plaintext secret is delegated straight through to
// `ssoProvider.configure()` unchanged. A new test group (below) covers this
// refactor's own new concern: a bounded-timeout / misbehaving `SsoProvider`
// call degrading to a typed failure rather than hanging or propagating an
// unhandled rejection.

import { describe, expect, it, vi } from "vitest";

import { ForbiddenError, OidcConfigAlreadyExistsError, OidcDiscoveryError } from "../domain/errors.js";
import { ConfigureOidc, DEFAULT_SSO_PROVIDER_TIMEOUT_MS, SsoProviderUnavailableError } from "./configure-oidc.js";

import type { LicenseStatus, LicenseStatusProvider } from "@knowhow/licensing";
import type { ConfigureSsoOidcInput, SsoConfigResult, SsoOidcConfig, SsoProvider } from "@knowhow/tier1-ports";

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

function fakeSsoProvider(
  result: SsoConfigResult | ((input: ConfigureSsoOidcInput) => SsoConfigResult),
  calls: ConfigureSsoOidcInput[] = [],
): Pick<SsoProvider, "configure"> {
  return {
    configure: async (input: ConfigureSsoOidcInput) => {
      calls.push(input);
      return typeof result === "function" ? result(input) : result;
    },
  };
}

const baseInput = {
  tenantId: "t-1",
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  clientSecret: "s3cr3t",
  allowedEmailDomain: "acme.com",
};

describe("ConfigureOidc.execute", () => {
  it("rejects a member acting user before calling ssoProvider.configure()", async () => {
    const configureCalls: ConfigureSsoOidcInput[] = [];
    const useCase = new ConfigureOidc({
      ssoProvider: fakeSsoProvider({ ok: true, config }, configureCalls),
    });

    await expect(useCase.execute({ actingRole: "member", ...baseInput })).rejects.toBeInstanceOf(ForbiddenError);
    expect(configureCalls).toEqual([]);
  });

  it("names the 'manage' action on 'OidcConfig' in the ForbiddenError raised for a member", async () => {
    const useCase = new ConfigureOidc({
      ssoProvider: fakeSsoProvider({ ok: true, config }),
    });

    const error = await useCase.execute({ actingRole: "member", ...baseInput }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as ForbiddenError).action).toBe("manage");
    expect((error as ForbiddenError).subject).toBe("OidcConfig");
  });

  it("R4: rejects with a typed OidcDiscoveryError, carrying the port's detail as the reason, when ssoProvider.configure() reports discovery_failed", async () => {
    const configureCalls: ConfigureSsoOidcInput[] = [];
    const useCase = new ConfigureOidc({
      ssoProvider: fakeSsoProvider({ ok: false, reason: "discovery_failed", detail: "unreachable" }, configureCalls),
    });

    const error = await useCase.execute({ actingRole: "admin", ...baseInput }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OidcDiscoveryError);
    expect((error as OidcDiscoveryError).reason).toBe("unreachable");
    expect(configureCalls).toHaveLength(1);
  });

  it("R3: propagates OidcConfigAlreadyExistsError when ssoProvider.configure() reports already_exists (tenant already has a config)", async () => {
    const useCase = new ConfigureOidc({
      ssoProvider: fakeSsoProvider({ ok: false, reason: "already_exists", detail: "Tenant t-1 already has an OIDC configuration" }),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBeInstanceOf(OidcConfigAlreadyExistsError);
  });

  it("delegates the plaintext client secret straight through to ssoProvider.configure(), and resolves to its returned config, for an admin", async () => {
    const configureCalls: ConfigureSsoOidcInput[] = [];
    const useCase = new ConfigureOidc({
      ssoProvider: fakeSsoProvider({ ok: true, config }, configureCalls),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toEqual(config);
    expect(configureCalls).toEqual([
      {
        tenantId: "t-1",
        issuer: "https://idp.example.com",
        clientId: "client-abc",
        clientSecret: "s3cr3t",
        allowedEmailDomain: "acme.com",
      },
    ]);
  });

  describe("bounded timeout / misbehaving ssoProvider (Design principle 6 — must degrade, never hang or throw an unhandled rejection)", () => {
    it("degrades a hanging ssoProvider.configure() call to a typed SsoProviderUnavailableError once the bounded timeout elapses", async () => {
      vi.useFakeTimers();
      try {
        const hangingProvider: Pick<SsoProvider, "configure"> = {
          configure: () => new Promise<SsoConfigResult>(() => {}), // never settles
        };
        const useCase = new ConfigureOidc({ ssoProvider: hangingProvider });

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

    it("degrades an ssoProvider.configure() call that rejects outright to the same typed SsoProviderUnavailableError, never propagating the raw rejection", async () => {
      const rejectingProvider: Pick<SsoProvider, "configure"> = {
        configure: () => Promise.reject(new Error("plugin crashed")),
      };
      const useCase = new ConfigureOidc({ ssoProvider: rejectingProvider });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBeInstanceOf(SsoProviderUnavailableError);
    });

    it("degrades an ssoProvider.configure() call that throws synchronously (never returns a promise at all) to the same typed SsoProviderUnavailableError", async () => {
      const syncThrowingProvider: Pick<SsoProvider, "configure"> = {
        configure: (): never => {
          throw new Error("plugin exploded synchronously");
        },
      };
      const useCase = new ConfigureOidc({ ssoProvider: syncThrowingProvider });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBeInstanceOf(SsoProviderUnavailableError);
    });
  });

  // ADR 0009 Gate 2 "managed" / plan-knowhow-phase-3.md Phase 4 — the
  // per-tenant license gate this use case now carries. `licenseStatusProvider`
  // omitted entirely (every test above) mirrors self-hosted mode, where main.ts
  // never wires this field (Gate 2 already gated activation once at boot).
  describe("managed-mode per-tenant license gate (ADR 0009 PL5)", () => {
    function fakeLicenseStatusProvider(status: LicenseStatus): Pick<LicenseStatusProvider, "getStatus"> {
      return { getStatus: async () => status };
    }

    it("denies BEFORE calling ssoProvider.configure() when the tenant's license is disabled", async () => {
      const configureCalls: ConfigureSsoOidcInput[] = [];
      const useCase = new ConfigureOidc({
        ssoProvider: fakeSsoProvider({ ok: true, config }, configureCalls),
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "disabled", reason: "subscription_lapsed", notValidSince: new Date() }),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBeInstanceOf(SsoProviderUnavailableError);
      expect(configureCalls).toEqual([]);
    });

    it("increments licenseGateDeniedCounter exactly once on denial", async () => {
      const add = vi.fn();
      const useCase = new ConfigureOidc({
        ssoProvider: fakeSsoProvider({ ok: true, config }),
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "disabled", reason: "expired", notValidSince: new Date() }),
        licenseGateDeniedCounter: { add },
      });

      await useCase.execute({ actingRole: "admin", ...baseInput }).catch(() => undefined);

      expect(add).toHaveBeenCalledTimes(1);
    });

    it("delegates through to ssoProvider.configure() as normal when the tenant's license is valid", async () => {
      const configureCalls: ConfigureSsoOidcInput[] = [];
      const useCase = new ConfigureOidc({
        ssoProvider: fakeSsoProvider({ ok: true, config }, configureCalls),
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toEqual(config);
      expect(configureCalls).toHaveLength(1);
    });
  });
});
