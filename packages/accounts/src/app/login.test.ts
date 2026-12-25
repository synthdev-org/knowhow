// Unit test for Login (rule-testing rule 4 — faked ports, no real crypto/DB).
// Includes a dedicated property test (mirroring
// packages/identity/src/app/api-key-resolver.test.ts's "never echoes"
// property test) proving a missing user and a wrong password are
// INDISTINGUISHABLE to the caller, per spec-accounts.md's no-account-
// existence-leak rule.

import { describe, expect, it, vi } from "vitest";

import { SsoUnavailableError } from "../domain/errors.js";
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

describe("Login.execute — passwordless user", () => {
  it("a user with passwordHash: null gets a plain unauthenticated, never a crash", async () => {
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: { ...ACTIVE_USER, passwordHash: null } }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    const result = await login.execute({ email: ACTIVE_USER.email, password: "anything" });

    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
  });
});

describe("Login SSO enforcement", () => {
  function withSso(isSsoEnforced: (tenantId: string) => Promise<boolean>, extra: { verifyCalls?: string[] } = {}) {
    const sessionStore = fakeSessionStore();
    const counts: unknown[] = [];
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true, verifyCalls: extra.verifyCalls }),
      sessionStore,
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      sso: { isSsoEnforced },
      metrics: { ssoLoginFailures: { add: (_n, a) => void counts.push(a) } },
    });
    return { login, sessionStore, counts };
  }

  it("refuses a correct password with sso_required when the tenant enforces SSO, minting no session", async () => {
    const { login, sessionStore, counts } = withSso(async () => true);

    await expect(login.execute({ email: ACTIVE_USER.email, password: "x" })).resolves.toEqual({ ok: false, reason: "sso_required" });
    expect(sessionStore.insertCalls).toHaveLength(0);
    expect(counts).toEqual([{ reason: "sso_required" }]);
  });

  it("reports sso_unavailable, minting no session, when a correct password meets a plugin outage", async () => {
    const { login, sessionStore, counts } = withSso(async () => { throw new SsoUnavailableError(); });

    await expect(login.execute({ email: ACTIVE_USER.email, password: "x" })).resolves.toEqual({ ok: false, reason: "sso_unavailable" });
    expect(sessionStore.insertCalls).toHaveLength(0);
    expect(counts).toEqual([{ reason: "sso_unavailable" }]);
  });

  it("does not swallow an unexpected error from the port", async () => {
    const { login } = withSso(async () => { throw new Error("boom"); });

    await expect(login.execute({ email: ACTIVE_USER.email, password: "x" })).rejects.toThrow("boom");
  });

  it("still answers a wrong password as unauthenticated when the plugin is down", async () => {
    const wrong = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: false }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      sso: { isSsoEnforced: async () => { throw new SsoUnavailableError(); } },
    });

    await expect(wrong.execute({ email: ACTIVE_USER.email, password: "x" })).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("asks the port about the user's own tenant only", async () => {
    const isSsoEnforced = vi.fn(async () => false);

    await withSso(isSsoEnforced).login.execute({ email: ACTIVE_USER.email, password: "x" });

    expect(isSsoEnforced).toHaveBeenCalledWith(TENANT_ID);
  });

  function wrongPasswordLogin(isSsoEnforced: (tenantId: string) => Promise<boolean>, user: User | null = ACTIVE_USER) {
    return new Login({
      userRepository: fakeUserRepository({ byEmail: user }),
      passwordHasher: fakePasswordHasher({ verifyResult: false }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      sso: { isSsoEnforced },
    });
  }

  it("a wrong password gets the same unauthenticated whatever the plugin says, and never waits on a hanging plugin", async () => {
    const isSsoEnforced = vi.fn(() => new Promise<boolean>(() => {})); // never settles

    await expect(wrongPasswordLogin(isSsoEnforced).execute({ email: ACTIVE_USER.email, password: "bad" })).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    await expect(wrongPasswordLogin(async () => true).execute({ email: ACTIVE_USER.email, password: "bad" })).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(isSsoEnforced).toHaveBeenCalledWith(TENANT_ID); // started concurrently with the verify
  });

  it("starts the enforcement check before the password verify finishes (overlapped, not sequential)", async () => {
    const order: string[] = [];
    const hasher = fakePasswordHasher({ verifyResult: true });
    const verify = hasher.verify.bind(hasher);
    hasher.verify = async (...a: Parameters<typeof verify>) => {
      order.push("verify-start");
      const r = await verify(...a);
      order.push("verify-end");
      return r;
    };
    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: hasher,
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      sso: { isSsoEnforced: async () => (order.push("sso"), true) },
    });

    await expect(login.execute({ email: ACTIVE_USER.email, password: "x" })).resolves.toEqual({ ok: false, reason: "sso_required" });
    expect(order.indexOf("sso")).toBeLessThan(order.indexOf("verify-end"));
  });

  it("does not consult the plugin for an unknown user, and a plugin throw on the wrong-password path is not an unhandled rejection", async () => {
    const never = vi.fn(async () => true);
    await expect(wrongPasswordLogin(never, null).execute({ email: "nobody@acme.test", password: "x" })).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(never).not.toHaveBeenCalled();

    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const boom = async () => {
        throw new Error("plugin down");
      };
      await expect(wrongPasswordLogin(boom).execute({ email: ACTIVE_USER.email, password: "bad" })).resolves.toEqual({ ok: false, reason: "unauthenticated" });
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("skips the enforcement check when asked to (claim flow), so a plugin outage cannot fail it", async () => {
    const isSsoEnforced = vi.fn(async () => true);

    await expect(withSso(isSsoEnforced).login.execute({ email: ACTIVE_USER.email, password: "x" }, { skipSsoCheck: true })).resolves.toMatchObject({ ok: true });
    expect(isSsoEnforced).not.toHaveBeenCalled();
  });

  it("logs in normally when the port says no (and with no port wired at all)", async () => {
    await expect(withSso(async () => false).login.execute({ email: ACTIVE_USER.email, password: "x" })).resolves.toMatchObject({ ok: true });
    await expect(buildLogin({ user: ACTIVE_USER, passwordMatches: true }).execute({ email: ACTIVE_USER.email, password: "x" })).resolves.toMatchObject({ ok: true });
  });
});
