// Unit test for Login (rule-testing rule 4 — faked ports, no real crypto/DB).
// Includes a dedicated property test (mirroring
// packages/identity/src/app/api-key-resolver.test.ts's "never echoes"
// property test) proving a missing user and a wrong password are
// INDISTINGUISHABLE to the caller, per spec-accounts.md's no-account-
// existence-leak rule.

import { describe, expect, it, vi } from "vitest";

import type { OidcConfig } from "../domain/oidc-config.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { User } from "../domain/user.js";
import { Login } from "./login.js";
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
// branch. `oidcConfigRepository` is entirely OPTIONAL on `LoginDeps`; every
// test above constructs `Login` without it, proving R12 adds no new
// behavior when SSO isn't wired (the exact pre-Phase-4 byte-identical
// behavior R1 already locked in).
function fakeOidcConfigRepository(config: OidcConfig | null): Pick<OidcConfigRepository, "findByTenantId"> & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    findByTenantId: vi.fn(async (tenantId: string) => {
      calls.push(tenantId);
      return config;
    }),
  };
}

const SSO_ENFORCED_CONFIG: OidcConfig = {
  id: "oidc-1",
  tenantId: TENANT_ID,
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  allowedEmailDomain: "acme.test",
  ssoEnforced: true,
  status: "active",
  hasBeenUsedSuccessfully: true,
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
};

describe("Login.execute — R12 (sso_required)", () => {
  it("a CORRECT password for a tenant with an active, ssoEnforced OidcConfig still returns sso_required, not a successful login", async () => {
    const oidcConfigRepository = fakeOidcConfigRepository(SSO_ENFORCED_CONFIG);
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      oidcConfigRepository,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result).toEqual({ ok: false, reason: "sso_required" });
    expect(oidcConfigRepository.calls).toEqual([TENANT_ID]);
  });

  it("checked only AFTER password verification succeeds — a wrong password still returns plain unauthenticated, never sso_required, and never even consults OidcConfigRepository", async () => {
    const oidcConfigRepository = fakeOidcConfigRepository(SSO_ENFORCED_CONFIG);
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: false }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      oidcConfigRepository,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "wrong" });

    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
    expect(oidcConfigRepository.calls).toEqual([]);
  });

  it("ignores enforcement on a saved public-mail-domain config, which SSO login start also ignores", async () => {
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      oidcConfigRepository: fakeOidcConfigRepository({ ...SSO_ENFORCED_CONFIG, allowedEmailDomain: "gmail.com" }),
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result.ok).toBe(true);
  });

  it("a config that is disabled (R13) never blocks password login, even with ssoEnforced left true on the row", async () => {
    const oidcConfigRepository = fakeOidcConfigRepository({ ...SSO_ENFORCED_CONFIG, status: "disabled" });
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      oidcConfigRepository,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result.ok).toBe(true);
  });

  it("R13/R14: a JIT-provisioned user (passwordHash: null) still gets a plain unauthenticated on password login even after SSO is disabled for their tenant — never a crash, and R13's 'reachability' for this user is restored via ResetPassword (see reset-password.test.ts), not a direct password attempt against a hash that was never set", async () => {
    const oidcConfigRepository = fakeOidcConfigRepository({ ...SSO_ENFORCED_CONFIG, status: "disabled" });
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: { ...ACTIVE_USER, passwordHash: null } }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      oidcConfigRepository,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "anything" });

    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("no config for the tenant at all proceeds to a normal successful login", async () => {
    const oidcConfigRepository = fakeOidcConfigRepository(null);
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      oidcConfigRepository,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(result.ok).toBe(true);
  });

  it("TIMING: sso_required and a plain wrong-password unauthenticated each pay exactly ONE PasswordHasher.verify call — R12 adds no new verify call on any branch, so it introduces no additional latency an SSO-enforced-tenant probe could observe beyond the OidcConfig lookup itself", async () => {
    const ssoVerifyCalls: string[] = [];
    const ssoLogin = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true, verifyCalls: ssoVerifyCalls }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      oidcConfigRepository: fakeOidcConfigRepository(SSO_ENFORCED_CONFIG),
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
      oidcConfigRepository: fakeOidcConfigRepository(SSO_ENFORCED_CONFIG),
      metrics: { ssoLoginFailures: { add } },
    });

    await login.execute({ email: ACTIVE_USER.email, password: "correct" });

    expect(add).toHaveBeenCalledWith(1, { reason: "sso_required" });
  });
});
