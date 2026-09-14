// Unit test for ResolveLoginMethod (rule-testing rule 4 — ports faked at
// the boundary). R7's login-page round trip.
//
// Phase 2 of plan-knowhow-phase-3.md: this use case now delegates the WHOLE
// round trip (domain extraction, config lookup, active-status check, and
// StartOidcLogin-equivalent composition) to an injected `SsoProvider` port
// instead of `OidcConfigRepository`/`StartOidcLogin` directly — the fake
// below fakes `SsoProvider.resolveLoginMethod` instead. This use case's own
// external contract (`ResolveLoginMethodResult` — `{method:'password'}` /
// `{method:'sso', startUrl}`) is unchanged; what moved is which collaborator
// decides it. New coverage: a misbehaving/timed-out `SsoProvider` must
// degrade to `{method:'password'}`, never propagate an unhandled rejection
// (Design principle 6 / EP6).
//
// plan-knowhow-phase-3.md Phase 4, ADR 0009 Gate 2 "managed" / PL5 (fixed,
// spec-tier1-sso-extraction-port.md Amended 2026-09-09) — the port's `sso`
// branch now carries `tenantId` back so this use case can run the SAME
// managed-mode per-tenant license gate every other SsoProvider call site
// runs, before handing an `sso` answer back to the caller. `tenantId` itself
// never crosses back out — every "verbatim" assertion below checks the
// PUBLIC `ResolveLoginMethodResult` shape, which still has no `tenantId`.

import { describe, expect, it, vi } from "vitest";

import type { ResolveSsoLoginMethodResult, SsoProvider } from "@knowhow/tier1-ports";

import { ResolveLoginMethod } from "./resolve-login-method.js";

const TENANT_ID = "tenant-1";

function fakeSsoProvider(result: ResolveSsoLoginMethodResult, calls: string[] = []): Pick<SsoProvider, "resolveLoginMethod"> {
  return {
    resolveLoginMethod: async ({ email }) => {
      calls.push(email);
      return result;
    },
  };
}

describe("ResolveLoginMethod.execute", () => {
  it("delegates to the ssoProvider, returning its {method:'sso', startUrl} answer with tenantId stripped back out", async () => {
    const calls: string[] = [];
    const useCase = new ResolveLoginMethod({
      ssoProvider: fakeSsoProvider({ method: "sso", startUrl: "https://idp.example.com/authorize?state=abc", tenantId: TENANT_ID }, calls),
    });

    await expect(useCase.execute({ email: "new.hire@acme.com" })).resolves.toEqual({
      method: "sso",
      startUrl: "https://idp.example.com/authorize?state=abc",
    });
    // The email is passed through to the port unchanged — domain
    // extraction/normalization is now the port's own responsibility, not
    // this use case's (it moved into InRepoSsoProvider).
    expect(calls).toEqual(["new.hire@acme.com"]);
  });

  it("delegates to the ssoProvider, returning its {method:'password'} result verbatim", async () => {
    const calls: string[] = [];
    const useCase = new ResolveLoginMethod({ ssoProvider: fakeSsoProvider({ method: "password" }, calls) });

    await expect(useCase.execute({ email: "someone@other.com" })).resolves.toEqual({ method: "password" });
    expect(calls).toEqual(["someone@other.com"]);
  });

  it("passes a malformed email straight through to the ssoProvider without pre-validating it itself", async () => {
    const calls: string[] = [];
    const useCase = new ResolveLoginMethod({ ssoProvider: fakeSsoProvider({ method: "password" }, calls) });

    await expect(useCase.execute({ email: "not-an-email" })).resolves.toEqual({ method: "password" });
    expect(calls).toEqual(["not-an-email"]);
  });

  it("Design principle 6: degrades to {method:'password'} (fail closed), never propagating an unhandled rejection, when the ssoProvider call rejects outright", async () => {
    const useCase = new ResolveLoginMethod({
      ssoProvider: {
        resolveLoginMethod: async () => {
          throw new Error("plugin exploded");
        },
      },
    });

    await expect(useCase.execute({ email: "user@acme.com" })).resolves.toEqual({ method: "password" });
  });

  it("Design principle 6: degrades to {method:'password'} (fail closed) when the ssoProvider throws synchronously", async () => {
    const useCase = new ResolveLoginMethod({
      ssoProvider: {
        resolveLoginMethod: (): never => {
          throw new Error("plugin exploded synchronously");
        },
      },
    });

    await expect(useCase.execute({ email: "user@acme.com" })).resolves.toEqual({ method: "password" });
  });

  it("EP6: degrades to {method:'password'} (fail closed) when the ssoProvider call hangs past the bounded timeout, instead of hanging the caller forever", async () => {
    vi.useFakeTimers();
    try {
      const useCase = new ResolveLoginMethod({
        ssoProvider: {
          resolveLoginMethod: () => new Promise<ResolveSsoLoginMethodResult>(() => {}), // never resolves
        },
      });

      const resultPromise = useCase.execute({ email: "user@acme.com" });
      // Comfortably past the use case's own DEFAULT_SSO_PROVIDER_TIMEOUT_MS
      // (3000ms) without hardcoding/importing that private constant.
      await vi.advanceTimersByTimeAsync(3001);

      await expect(resultPromise).resolves.toEqual({ method: "password" });
    } finally {
      vi.useRealTimers();
    }
  });
});

// plan-knowhow-phase-3.md Phase 4, ADR 0009 Gate 2 "managed" / PL5 — mirrors
// login.test.ts's own "PL5 managed-mode per-tenant license gate" describe
// block for the sibling isSsoEnforced call site; this suite only proves
// ResolveLoginMethod actually wires and consults the gate using the port's
// resolved tenantId, not the gate's own internal branch logic (already
// covered by sso-provider-license-gate.test.ts).
describe("ResolveLoginMethod.execute — PL5 managed-mode per-tenant license gate", () => {
  const DISABLED_STATUS = { state: "disabled" as const, reason: "expired" as const, notValidSince: new Date() };

  it("a disabled license denies the gate and degrades to {method:'password'}, even though the real SsoProvider reports {method:'sso'}", async () => {
    const calls: string[] = [];
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue(DISABLED_STATUS) };
    const useCase = new ResolveLoginMethod({
      ssoProvider: fakeSsoProvider({ method: "sso", startUrl: "https://idp.example.com/authorize?state=abc", tenantId: TENANT_ID }, calls),
      licenseStatusProvider,
    });

    await expect(useCase.execute({ email: "employee@acme.com" })).resolves.toEqual({ method: "password" });
    expect(licenseStatusProvider.getStatus).toHaveBeenCalledWith(TENANT_ID);
  });

  it("a valid license keeps the real provider's {method:'sso'} answer in effect", async () => {
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue({ state: "valid" as const }) };
    const useCase = new ResolveLoginMethod({
      ssoProvider: fakeSsoProvider({ method: "sso", startUrl: "https://idp.example.com/authorize?state=abc", tenantId: TENANT_ID }),
      licenseStatusProvider,
    });

    await expect(useCase.execute({ email: "employee@acme.com" })).resolves.toEqual({
      method: "sso",
      startUrl: "https://idp.example.com/authorize?state=abc",
    });
  });

  it("no licenseStatusProvider wired (self-hosted mode) — always-open no-op, unchanged pre-fix behavior", async () => {
    const useCase = new ResolveLoginMethod({
      ssoProvider: fakeSsoProvider({ method: "sso", startUrl: "https://idp.example.com/authorize?state=abc", tenantId: TENANT_ID }),
    });

    await expect(useCase.execute({ email: "employee@acme.com" })).resolves.toEqual({
      method: "sso",
      startUrl: "https://idp.example.com/authorize?state=abc",
    });
  });

  it("a password-method answer never consults the license gate — there is no tenantId to gate on", async () => {
    const licenseStatusProvider = { getStatus: vi.fn() };
    const useCase = new ResolveLoginMethod({
      ssoProvider: fakeSsoProvider({ method: "password" }),
      licenseStatusProvider,
    });

    await expect(useCase.execute({ email: "nobody@acme.com" })).resolves.toEqual({ method: "password" });
    expect(licenseStatusProvider.getStatus).not.toHaveBeenCalled();
  });

  it("increments the shared licenseGateDeniedCounter on a denial, exactly like the other seven gated use cases", async () => {
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue(DISABLED_STATUS) };
    const add = vi.fn();
    const useCase = new ResolveLoginMethod({
      ssoProvider: fakeSsoProvider({ method: "sso", startUrl: "https://idp.example.com/authorize?state=abc", tenantId: TENANT_ID }),
      licenseStatusProvider,
      licenseGateDeniedCounter: { add },
    });

    await useCase.execute({ email: "employee@acme.com" });

    expect(add).toHaveBeenCalledWith(1);
  });
});
