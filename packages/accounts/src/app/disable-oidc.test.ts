// Unit test for DisableOidc (rule-testing rule 4 — faked SsoProvider port,
// per plan-knowhow-phase-3.md Phase 2's refactor of this use case onto
// `@knowhow/tier1-ports`'s SsoProvider). R13's own behavioral proof
// (disabling immediately stops routing/enforcement) is Phase 4's job, once
// ResolveLoginMethod/Login.execute exist to observe — this phase only
// proves the authorize-then-delegate wiring itself (R6), now one level
// further out, plus the new bounded-timeout degrade behavior.

import type { LicenseStatus, LicenseStatusProvider } from "@knowhow/licensing";
import type { SsoDisableResult, SsoProvider } from "@knowhow/tier1-ports";
import { describe, expect, it, vi } from "vitest";

import { ForbiddenError, OidcConfigNotFoundError } from "../domain/errors.js";
import { DisableOidc, SsoProviderUnavailableError } from "./disable-oidc.js";

function fakeSsoProvider(
  result: SsoDisableResult | (() => never),
  calls: string[] = [],
): Pick<SsoProvider, "disable"> {
  return {
    disable: async (tenantId: string) => {
      calls.push(tenantId);
      if (typeof result === "function") {
        result();
      }
      return result as SsoDisableResult;
    },
  };
}

describe("DisableOidc.execute", () => {
  it("rejects a member acting user before touching the ssoProvider", async () => {
    const calls: string[] = [];
    const useCase = new DisableOidc({ ssoProvider: fakeSsoProvider({ ok: true }, calls) });

    await expect(useCase.execute({ actingRole: "member", tenantId: "t-1" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("names the 'manage' action on 'OidcConfig' in the ForbiddenError raised for a member", async () => {
    const useCase = new DisableOidc({ ssoProvider: fakeSsoProvider({ ok: true }) });

    const error = await useCase.execute({ actingRole: "member", tenantId: "t-1" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as ForbiddenError).action).toBe("manage");
    expect((error as ForbiddenError).subject).toBe("OidcConfig");
  });

  it("delegates to the ssoProvider for an admin acting user", async () => {
    const calls: string[] = [];
    const useCase = new DisableOidc({ ssoProvider: fakeSsoProvider({ ok: true }, calls) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toBeUndefined();
    expect(calls).toEqual(["t-1"]);
  });

  it("maps the ssoProvider's typed not_found result to OidcConfigNotFoundError", async () => {
    const useCase = new DisableOidc({
      ssoProvider: fakeSsoProvider({ ok: false, reason: "not_found", detail: "no config" }),
    });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).rejects.toBeInstanceOf(OidcConfigNotFoundError);
  });

  it("maps the ssoProvider's typed unavailable result to SsoProviderUnavailableError", async () => {
    const useCase = new DisableOidc({
      ssoProvider: fakeSsoProvider({ ok: false, reason: "unavailable", detail: "plugin down" }),
    });

    const error = await useCase.execute({ actingRole: "admin", tenantId: "t-1" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SsoProviderUnavailableError);
    expect((error as SsoProviderUnavailableError).tenantId).toBe("t-1");
  });

  it("degrades a rejected ssoProvider call to SsoProviderUnavailableError instead of an unhandled rejection", async () => {
    const useCase = new DisableOidc({
      ssoProvider: {
        disable: () => Promise.reject(new Error("connection reset")),
      },
    });

    const error = await useCase.execute({ actingRole: "admin", tenantId: "t-1" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SsoProviderUnavailableError);
  });

  it("degrades a synchronously-throwing ssoProvider call to SsoProviderUnavailableError", async () => {
    const useCase = new DisableOidc({
      ssoProvider: fakeSsoProvider(() => {
        throw new Error("boom");
      }),
    });

    const error = await useCase.execute({ actingRole: "admin", tenantId: "t-1" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SsoProviderUnavailableError);
  });

  it("degrades a timed-out ssoProvider call to SsoProviderUnavailableError and warns, never hanging or throwing an uncaught TimeoutError", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const useCase = new DisableOidc({
        ssoProvider: {
          // Never resolves within the test's lifetime — the bounded timeout
          // wrapper, not this fake, is what must cut the call off.
          disable: () => new Promise<SsoDisableResult>(() => {}),
        },
      });

      const pending = useCase.execute({ actingRole: "admin", tenantId: "t-1" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(3000);
      const error = await pending;

      expect(error).toBeInstanceOf(SsoProviderUnavailableError);
      expect(warnSpy).toHaveBeenCalledWith("accounts: ssoProvider call timed out", { method: "disable", tenantId: "t-1" });
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // ADR 0009 Gate 2 "managed" / plan-knowhow-phase-3.md Phase 4 — see
  // configure-oidc.test.ts's identical describe block for the full rationale.
  describe("managed-mode per-tenant license gate (ADR 0009 PL5)", () => {
    function fakeLicenseStatusProvider(status: LicenseStatus): Pick<LicenseStatusProvider, "getStatus"> {
      return { getStatus: async () => status };
    }

    it("denies BEFORE calling ssoProvider.disable() when the tenant's license is disabled", async () => {
      const calls: string[] = [];
      const useCase = new DisableOidc({
        ssoProvider: fakeSsoProvider({ ok: true }, calls),
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "disabled", reason: "subscription_lapsed", notValidSince: new Date() }),
      });

      await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).rejects.toBeInstanceOf(SsoProviderUnavailableError);
      expect(calls).toEqual([]);
    });

    it("delegates through to ssoProvider.disable() as normal when the tenant's license is valid", async () => {
      const calls: string[] = [];
      const useCase = new DisableOidc({
        ssoProvider: fakeSsoProvider({ ok: true }, calls),
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
      });

      await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toBeUndefined();
      expect(calls).toEqual(["t-1"]);
    });
  });
});
