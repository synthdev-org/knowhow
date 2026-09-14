// Unit test for Login (rule-testing rule 4 — faked ports, no real crypto/DB).
// Includes a dedicated property test (mirroring
// packages/identity/src/app/api-key-resolver.test.ts's "never echoes"
// property test) proving a missing user and a wrong password are
// INDISTINGUISHABLE to the caller, per spec-accounts.md's no-account-
// existence-leak rule.

import { describe, expect, it, vi } from "vitest";

import type { User } from "../domain/user.js";
import { Login } from "./login.js";

import type { SsoProvider } from "@knowhow/tier1-ports";
import {
  NOW,
  TENANT_ID,
  fakePasswordHasher,
  fakeSessionStore,
  fakeUserRepository,
  fixedClock,
  fixedTokenGenerator,
} from "./test-support.js";

function buildLogin(overrides: {
  user: User | null;
  passwordMatches: boolean;
  verifyCalls?: string[];
}) {
  return new Login({
    userRepository: fakeUserRepository({ byEmail: overrides.user }),
    passwordHasher: fakePasswordHasher({
      verifyResult: overrides.passwordMatches,
      verifyCalls: overrides.verifyCalls,
    }),
    sessionStore: fakeSessionStore(),
    secureTokenGenerator: fixedTokenGenerator("raw-token"),
    clock: fixedClock(),
    sessionTtlMs: 3_600_000,
  });
}

const ACTIVE_USER: User = {
  id: "user-1",
  tenantId: TENANT_ID,
  email: "user@acme.test",
  passwordHash: "stored-hash",
  role: "member",
  status: "active",
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
};

describe("Login.execute", () => {
  it("returns ok:false unauthenticated when no user exists for the email", async () => {
    const login = buildLogin({ user: null, passwordMatches: false });

    await expect(login.execute({ email: "nobody@acme.test", password: "x" })).resolves.toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it("returns ok:false unauthenticated when the user is suspended", async () => {
    const login = buildLogin({
      user: { ...ACTIVE_USER, status: "suspended" },
      passwordMatches: true,
    });

    await expect(login.execute({ email: ACTIVE_USER.email, password: "x" })).resolves.toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it("returns ok:false unauthenticated when the password does not match", async () => {
    const login = buildLogin({ user: ACTIVE_USER, passwordMatches: false });

    await expect(login.execute({ email: ACTIVE_USER.email, password: "wrong" })).resolves.toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it("issues a session on a valid active-user login", async () => {
    const login = buildLogin({ user: ACTIVE_USER, passwordMatches: true });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.token).toBe("raw-token");
      expect(result.session.userId).toBe(ACTIVE_USER.id);
      expect(result.session.tenantId).toBe(ACTIVE_USER.tenantId);
    }
  });

  it("still pays a PasswordHasher.verify (against a dummy hash) when no user exists — no timing oracle", async () => {
    const verifyCalls: string[] = [];
    const login = buildLogin({ user: null, passwordMatches: false, verifyCalls });

    const result = await login.execute({ email: "nobody@acme.test", password: "x" });

    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
    // The dummy verify ran, and never against a real stored hash.
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0]).not.toBe(ACTIVE_USER.passwordHash);
  });

  it("still pays a PasswordHasher.verify (against a dummy hash) when the user is suspended — no timing oracle", async () => {
    const verifyCalls: string[] = [];
    const login = buildLogin({
      user: { ...ACTIVE_USER, status: "suspended" },
      passwordMatches: true,
      verifyCalls,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "x" });

    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
    expect(verifyCalls).toHaveLength(1);
    // Even a suspended user's REAL hash is never what gets verified against.
    expect(verifyCalls[0]).not.toBe(ACTIVE_USER.passwordHash);
  });

  it("PROPERTY: a missing user and a wrong password produce the IDENTICAL return value", async () => {
    const missingUserResult = await buildLogin({ user: null, passwordMatches: false }).execute({
      email: "nobody@acme.test",
      password: "irrelevant",
    });

    const wrongPasswordResult = await buildLogin({
      user: ACTIVE_USER,
      passwordMatches: false,
    }).execute({ email: ACTIVE_USER.email, password: "wrong" });

    expect(missingUserResult).toEqual({ ok: false, reason: "unauthenticated" });
    expect(wrongPasswordResult).toEqual({ ok: false, reason: "unauthenticated" });
    expect(missingUserResult).toEqual(wrongPasswordResult);
  });
});

// docs/plans/plan-sso-delivery.md Phase 4 — R12's sso-enforced-blocks-password
// branch. `ssoProvider` is entirely OPTIONAL on `LoginDeps`; every test above
// constructs `Login` without it, proving R12 adds no new behavior when SSO
// isn't wired (the exact pre-Phase-4 byte-identical behavior R1 already
// locked in).
//
// plan-knowhow-phase-3.md Phase 4 — this fake now backs `SsoProvider.
// isSsoEnforced` directly (a plain boolean) rather than an `OidcConfig` row
// `Login` itself used to interpret `status === "active" && ssoEnforced`
// from; that interpretation is now the real `SsoProvider`'s own concern
// (spec-tier1-sso-extraction-port.md), so this fake collapses the old
// "disabled config"/"no config" scenarios into "isSsoEnforced resolves
// false" — the one shape `Login` itself branches on.
function fakeSsoProvider(enforced: boolean): Pick<SsoProvider, "isSsoEnforced"> & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    isSsoEnforced: vi.fn(async (tenantId: string) => {
      calls.push(tenantId);
      return enforced;
    }),
  };
}

describe("Login.execute — R12 (sso_required)", () => {
  it("a CORRECT password for a tenant SsoProvider reports as SSO-enforced still returns sso_required, not a successful login", async () => {
    const ssoProvider = fakeSsoProvider(true);
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result).toEqual({ ok: false, reason: "sso_required" });
    expect(ssoProvider.calls).toEqual([TENANT_ID]);
  });

  it("checked only AFTER password verification succeeds — a wrong password still returns plain unauthenticated, never sso_required, and never even consults SsoProvider", async () => {
    const ssoProvider = fakeSsoProvider(true);
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: false }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "wrong" });

    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
    expect(ssoProvider.calls).toEqual([]);
  });

  it("isSsoEnforced resolving false (disabled config, no config, or SSO absent) never blocks password login", async () => {
    const ssoProvider = fakeSsoProvider(false);
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result.ok).toBe(true);
  });

  it("R13/R14: a JIT-provisioned user (passwordHash: null) still gets a plain unauthenticated on password login even after SSO is disabled for their tenant — never a crash, and R13's 'reachability' for this user is restored via ResetPassword (see reset-password.test.ts), not a direct password attempt against a hash that was never set", async () => {
    const ssoProvider = fakeSsoProvider(false);
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: { ...ACTIVE_USER, passwordHash: null } }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "anything" });

    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("TIMING: sso_required and a plain wrong-password unauthenticated each pay exactly ONE PasswordHasher.verify call — R12 adds no new verify call on any branch, so it introduces no additional latency an SSO-enforced-tenant probe could observe beyond the isSsoEnforced lookup itself", async () => {
    const ssoVerifyCalls: string[] = [];
    const ssoLogin = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true, verifyCalls: ssoVerifyCalls }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider: fakeSsoProvider(true),
    });
    await ssoLogin.execute({ email: ACTIVE_USER.email, password: "correct" });

    const wrongVerifyCalls: string[] = [];
    const wrongLogin = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: false, verifyCalls: wrongVerifyCalls }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });
    await wrongLogin.execute({ email: ACTIVE_USER.email, password: "wrong" });

    expect(ssoVerifyCalls).toHaveLength(1);
    expect(wrongVerifyCalls).toHaveLength(1);
  });

  it("increments the ssoLoginFailures metric with reason:'sso_required'", async () => {
    const add = vi.fn();
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider: fakeSsoProvider(true),
      metrics: { ssoLoginFailures: { add } },
    });

    await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(add).toHaveBeenCalledWith(1, { reason: "sso_required" });
  });
});

// plan-knowhow-phase-3.md Phase 2 (EP6/EP7) / NFR "Reliability" — isSsoEnforced
// sits on every login attempt's critical path once SSO is wired, so a hung or
// misbehaving plugin call must degrade to "not enforced" (false) rather than
// hanging or throwing out of Login.execute — mirrors disable-oidc.test.ts's
// own timeout/misbehaving-plugin tests for the sibling call sites.
describe("Login.execute — bounded timeout / misbehaving-plugin degrade on isSsoEnforced", () => {
  it("degrades a timed-out ssoProvider.isSsoEnforced call to false (not enforced), warns, and never hangs", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const login = new Login({
        userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
        passwordHasher: fakePasswordHasher({ verifyResult: true }),
        sessionStore: fakeSessionStore(),
        secureTokenGenerator: fixedTokenGenerator("raw-token"),
        clock: fixedClock(),
        sessionTtlMs: 3_600_000,
        ssoProvider: {
          // Never resolves within the test's lifetime — the bounded timeout
          // wrapper, not this fake, is what must cut the call off.
          isSsoEnforced: () => new Promise<boolean>(() => {}),
        },
      });

      const pending = login.execute({ email: ACTIVE_USER.email, password: "correct" });
      await vi.advanceTimersByTimeAsync(3000);
      const result = await pending;

      expect(result.ok).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith("accounts: ssoProvider call timed out", { method: "isSsoEnforced", tenantId: TENANT_ID });
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("degrades a synchronously-throwing ssoProvider.isSsoEnforced call to false (not enforced), never propagating the throw", async () => {
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider: {
        isSsoEnforced: () => {
          throw new Error("boom");
        },
      },
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result.ok).toBe(true);
  });

  it("degrades a rejecting ssoProvider.isSsoEnforced call to false (not enforced), never propagating the rejection", async () => {
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider: {
        isSsoEnforced: async () => {
          throw new Error("boom");
        },
      },
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result.ok).toBe(true);
  });
});

// plan-knowhow-phase-3.md Phase 4, ADR 0009 Gate 2 "managed" / PL5 —
// isSsoEnforced now carries the SAME per-tenant managed-mode license gate
// the six admin-facing OIDC use cases carry (sso-provider-license-gate.ts's
// own header comment: corrected from an earlier revision that left this
// call site ungated on the mistaken premise it "already fails closed on its
// own"). Mirrors sso-provider-license-gate.test.ts's own DISABLED_STATUS
// fixture rather than re-deriving license-gate outcome branches here — this
// suite only proves `Login` actually wires and consults the gate, not the
// gate's own internal branch logic (already covered there).
describe("Login.execute — PL5 managed-mode per-tenant license gate on isSsoEnforced", () => {
  const DISABLED_STATUS = { state: "disabled" as const, reason: "expired" as const, notValidSince: NOW };

  it("a disabled license denies the gate and falls back to ordinary password login, even though the real SsoProvider reports SSO enforced", async () => {
    const ssoProvider = fakeSsoProvider(true);
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue(DISABLED_STATUS) };
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider,
      licenseStatusProvider,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result.ok).toBe(true);
    // The gate denies BEFORE the real provider's own isSsoEnforced is ever
    // consulted — same "deny before delegating" shape every other gated
    // call site uses.
    expect(ssoProvider.calls).toEqual([]);
  });

  it("a valid license keeps isSsoEnforced's real answer in effect (still blocks password login when SSO is enforced)", async () => {
    const ssoProvider = fakeSsoProvider(true);
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue({ state: "valid" as const }) };
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider,
      licenseStatusProvider,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result).toEqual({ ok: false, reason: "sso_required" });
    expect(ssoProvider.calls).toEqual([TENANT_ID]);
  });

  it("no licenseStatusProvider wired (self-hosted mode, or SSO's own gate deps omitted) — always-open no-op, unchanged pre-fix behavior", async () => {
    const ssoProvider = fakeSsoProvider(true);
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result).toEqual({ ok: false, reason: "sso_required" });
  });

  it("increments the shared licenseGateDeniedCounter on a denial, exactly like the other six gated use cases", async () => {
    const ssoProvider = fakeSsoProvider(true);
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue(DISABLED_STATUS) };
    const add = vi.fn();
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      ssoProvider,
      licenseStatusProvider,
      licenseGateDeniedCounter: { add },
    });

    await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(add).toHaveBeenCalledWith(1);
  });
});
