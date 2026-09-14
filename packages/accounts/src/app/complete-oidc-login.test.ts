// Unit test for CompleteOidcLogin (rule-testing rule 4 — "fakes/mocks only
// at ports"). Refactored (plan-knowhow-phase-3.md Phase 2) to fake the
// injected `SsoProvider` port instead of `OidcLoginAttemptRepository`/
// `AuthenticationMethod`/`OidcConfigRepository` directly — same
// authorize-then-delegate shape, same external `CompleteOidcLoginResult`
// contract, same behavioral assertions for every scenario the pre-refactor
// suite covered, just one level further out.
//
// CRITICAL (spec-tier1-sso-extraction-port.md Requirement EP5, Design
// principle 4): the JIT-provisioning ordering test below —
// `UserRepository.insert` before `ssoProvider.linkProvisionedUser`, and
// `UserRepository.insert` NEVER called for an `existing_identity`
// resolution — is the single most safety-critical assertion in this file.

import { describe, expect, it, vi } from "vitest";

import type { LicenseStatus, LicenseStatusProvider } from "@knowhow/licensing";
import type { CompleteSsoLoginInput, CompleteSsoLoginResult, LinkProvisionedUserInput, LinkProvisionedUserResult } from "@knowhow/tier1-ports";

import { CompleteOidcLogin, type CompleteOidcLoginDeps } from "./complete-oidc-login.js";
import { NOW, TENANT_ID, fakeSessionStore, fakeUserRepository, fixedClock, fixedTokenGenerator, makeUser } from "./test-support.js";

const VALID_INPUT = { state: "real-state", authorizationCode: "code-from-idp", redirectUri: "https://x/callback" };

const EXISTING_IDENTITY_RESULT: CompleteSsoLoginResult = {
  ok: true,
  resolution: "existing_identity",
  tenantId: TENANT_ID,
  userId: "user-1",
};

const NEEDS_PROVISIONING_RESULT: CompleteSsoLoginResult = {
  ok: true,
  resolution: "needs_provisioning",
  tenantId: TENANT_ID,
  email: "new.user@acme.test",
  subject: "sub-123",
};

/** Records call order across BOTH ports (a single shared array), so the
 *  JIT-provisioning ordering test can assert relative order, not just that
 *  both were called. */
function fakeSsoProvider(options: {
  completeLoginResult?: CompleteSsoLoginResult | (() => Promise<CompleteSsoLoginResult>);
  linkProvisionedUserResult?: LinkProvisionedUserResult | (() => Promise<LinkProvisionedUserResult>);
  callOrder?: string[];
}): Pick<import("@knowhow/tier1-ports").SsoProvider, "completeLogin" | "linkProvisionedUser"> & {
  completeLoginCalls: CompleteSsoLoginInput[];
  linkProvisionedUserCalls: LinkProvisionedUserInput[];
} {
  const completeLoginCalls: CompleteSsoLoginInput[] = [];
  const linkProvisionedUserCalls: LinkProvisionedUserInput[] = [];
  const callOrder = options.callOrder ?? [];

  return {
    completeLoginCalls,
    linkProvisionedUserCalls,
    completeLogin: vi.fn(async (input: CompleteSsoLoginInput) => {
      completeLoginCalls.push(input);
      callOrder.push("ssoProvider.completeLogin");
      const result = options.completeLoginResult ?? EXISTING_IDENTITY_RESULT;
      return typeof result === "function" ? result() : result;
    }),
    linkProvisionedUser: vi.fn(async (input: LinkProvisionedUserInput) => {
      linkProvisionedUserCalls.push(input);
      callOrder.push("ssoProvider.linkProvisionedUser");
      const result = options.linkProvisionedUserResult ?? { ok: true };
      return typeof result === "function" ? result() : result;
    }),
  };
}

function fakeCounter(): { add: (value: number, attributes?: Record<string, unknown>) => void; calls: Array<{ value: number; attributes?: Record<string, unknown> }> } {
  const calls: Array<{ value: number; attributes?: Record<string, unknown> }> = [];
  return {
    calls,
    add: (value, attributes) => {
      calls.push({ value, attributes });
    },
  };
}

function buildDeps(overrides: {
  ssoProvider?: ReturnType<typeof fakeSsoProvider>;
  userRepository?: ReturnType<typeof fakeUserRepository>;
  metrics?: CompleteOidcLoginDeps["metrics"];
}): CompleteOidcLoginDeps & {
  ssoProvider: ReturnType<typeof fakeSsoProvider>;
  userRepository: ReturnType<typeof fakeUserRepository>;
  sessionStore: ReturnType<typeof fakeSessionStore>;
} {
  const ssoProvider = overrides.ssoProvider ?? fakeSsoProvider({});
  const userRepository = overrides.userRepository ?? fakeUserRepository({ activeUsers: [makeUser("user-1", "member")] });
  return {
    ssoProvider,
    userRepository,
    sessionStore: fakeSessionStore(),
    secureTokenGenerator: fixedTokenGenerator("session-token"),
    clock: fixedClock(),
    sessionTtlMs: 3_600_000,
    metrics: overrides.metrics,
  };
}

describe("CompleteOidcLogin.execute", () => {
  it.each([
    ["invalid_or_expired_attempt", "invalid_or_expired_attempt"],
    ["unauthenticated", "unauthenticated"],
    ["domain_not_allowed", "domain_not_allowed"],
    ["email_not_verified", "email_not_verified"],
    ["idp_unavailable", "idp_unavailable"],
  ] as const)("passes a '%s' ssoProvider.completeLogin failure straight through, mints no session", async (reason, expected) => {
    const deps = buildDeps({ ssoProvider: fakeSsoProvider({ completeLoginResult: { ok: false, reason } }) });

    await expect(new CompleteOidcLogin(deps).execute(VALID_INPUT)).resolves.toEqual({ ok: false, reason: expected });
    expect(deps.sessionStore.insertCalls).toEqual([]);
    expect(deps.userRepository.insertCalls).toEqual([]);
  });

  it("existing_identity: hydrates the user via UserRepository.findById and mints a session, never calling UserRepository.insert", async () => {
    const deps = buildDeps({});

    const result = await new CompleteOidcLogin(deps).execute(VALID_INPUT);

    expect(result).toEqual({ ok: true, token: "session-token", session: expect.objectContaining({ userId: "user-1" }) });
    expect(deps.sessionStore.insertCalls).toEqual([{ userId: "user-1", tenantId: TENANT_ID, tokenHash: expect.anything(), expiresAt: expect.any(String) }]);
    expect(deps.ssoProvider.linkProvisionedUserCalls).toEqual([]);
  });

  it("existing_identity: a missing/inactive hydrated user fails closed to unauthenticated, mints no session", async () => {
    const deps = buildDeps({ userRepository: fakeUserRepository({ activeUsers: [] }) });

    await expect(new CompleteOidcLogin(deps).execute(VALID_INPUT)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(deps.sessionStore.insertCalls).toEqual([]);
  });

  it("needs_provisioning: creates the user, links it, then mints a session", async () => {
    const callOrder: string[] = [];
    const ssoProvider = fakeSsoProvider({ completeLoginResult: NEEDS_PROVISIONING_RESULT, callOrder });
    const userRepository = fakeUserRepository({ insertResult: "echo" });
    const deps = buildDeps({ ssoProvider, userRepository });

    const result = await new CompleteOidcLogin(deps).execute(VALID_INPUT);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.token).toBe("session-token");
    }
    expect(userRepository.insertCalls).toEqual([{ tenantId: TENANT_ID, email: "new.user@acme.test", passwordHash: null, role: "member" }]);
    expect(ssoProvider.linkProvisionedUserCalls).toEqual([{ tenantId: TENANT_ID, userId: "user-1", subject: "sub-123" }]);
    expect(deps.sessionStore.insertCalls).toHaveLength(1);
  });

  it("needs_provisioning: UserRepository.insert happens strictly BEFORE ssoProvider.linkProvisionedUser (Design principle 4 / EP5)", async () => {
    const callOrder: string[] = [];
    const userRepository = fakeUserRepository({
      insertResult: async (input) => {
        callOrder.push("userRepository.insert");
        return { id: "user-new", tenantId: input.tenantId, email: input.email, passwordHash: input.passwordHash, role: input.role, status: "active", createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() };
      },
    });
    const ssoProvider = fakeSsoProvider({ completeLoginResult: NEEDS_PROVISIONING_RESULT, callOrder });
    const deps = buildDeps({ ssoProvider, userRepository });

    await new CompleteOidcLogin(deps).execute(VALID_INPUT);

    expect(callOrder).toEqual(["ssoProvider.completeLogin", "userRepository.insert", "ssoProvider.linkProvisionedUser"]);
  });

  it("existing_identity: UserRepository.insert is NEVER called (the safety-critical negative case)", async () => {
    const userRepository = fakeUserRepository({ activeUsers: [makeUser("user-1", "member")] });
    const deps = buildDeps({ userRepository });

    await new CompleteOidcLogin(deps).execute(VALID_INPUT);

    expect(userRepository.insertCalls).toEqual([]);
  });

  it("needs_provisioning: a failed linkProvisionedUser fails the whole login closed (idp_unavailable), mints no session, but the user row already inserted is not retracted", async () => {
    const ssoProvider = fakeSsoProvider({ completeLoginResult: NEEDS_PROVISIONING_RESULT, linkProvisionedUserResult: { ok: false, reason: "unavailable" } });
    const userRepository = fakeUserRepository({ insertResult: "echo" });
    const deps = buildDeps({ ssoProvider, userRepository });

    await expect(new CompleteOidcLogin(deps).execute(VALID_INPUT)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(deps.sessionStore.insertCalls).toEqual([]);
    expect(userRepository.insertCalls).toHaveLength(1);
  });

  it("a timed-out ssoProvider.completeLogin call degrades to idp_unavailable, never leaving an unhandled rejection", async () => {
    vi.useFakeTimers();
    try {
      const hang = new Promise<CompleteSsoLoginResult>(() => {
        // never resolves — simulates a hung plugin call.
      });
      const deps = buildDeps({ ssoProvider: fakeSsoProvider({ completeLoginResult: () => hang }) });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const promise = new CompleteOidcLogin(deps).execute(VALID_INPUT);
      await vi.advanceTimersByTimeAsync(3_000);

      await expect(promise).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
      expect(warn).toHaveBeenCalledWith("accounts: ssoProvider call timed out", expect.objectContaining({ method: "completeLogin" }));
      warn.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a rejecting (misbehaving) ssoProvider.linkProvisionedUser call degrades the whole login to idp_unavailable, never propagating the rejection", async () => {
    const ssoProvider = fakeSsoProvider({
      completeLoginResult: NEEDS_PROVISIONING_RESULT,
      linkProvisionedUserResult: () => Promise.reject(new Error("plugin exploded")),
    });
    const userRepository = fakeUserRepository({ insertResult: "echo" });
    const deps = buildDeps({ ssoProvider, userRepository });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(new CompleteOidcLogin(deps).execute(VALID_INPUT)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(deps.sessionStore.insertCalls).toEqual([]);
    expect(warn).toHaveBeenCalledWith("accounts: ssoProvider call failed", expect.objectContaining({ method: "linkProvisionedUser" }));
    warn.mockRestore();
  });

  it("a synchronously-throwing (never returns a promise at all) ssoProvider.completeLogin degrades to idp_unavailable, never propagating the raw exception", async () => {
    const deps = buildDeps({
      ssoProvider: {
        completeLoginCalls: [],
        linkProvisionedUserCalls: [],
        completeLogin: (): never => {
          throw new Error("plugin exploded synchronously");
        },
        linkProvisionedUser: async () => ({ ok: true }),
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(new CompleteOidcLogin(deps).execute(VALID_INPUT)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(deps.sessionStore.insertCalls).toEqual([]);
    expect(warn).toHaveBeenCalledWith("accounts: ssoProvider call failed", expect.objectContaining({ method: "completeLogin" }));
    warn.mockRestore();
  });

  it("a synchronously-throwing (never returns a promise at all) ssoProvider.linkProvisionedUser degrades the whole login to idp_unavailable, never propagating the raw exception", async () => {
    const userRepository = fakeUserRepository({ insertResult: "echo" });
    const deps = buildDeps({
      ssoProvider: {
        completeLoginCalls: [],
        linkProvisionedUserCalls: [],
        completeLogin: async () => NEEDS_PROVISIONING_RESULT,
        linkProvisionedUser: (): never => {
          throw new Error("plugin exploded synchronously");
        },
      },
      userRepository,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(new CompleteOidcLogin(deps).execute(VALID_INPUT)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(deps.sessionStore.insertCalls).toEqual([]);
    expect(userRepository.insertCalls).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith("accounts: ssoProvider call failed", expect.objectContaining({ method: "linkProvisionedUser" }));
    warn.mockRestore();
  });

  it("on success flips no config flag itself (that's now ssoProvider.completeLogin's own job) — passes tenantId through unchanged", async () => {
    const ssoProvider = fakeSsoProvider({});
    const deps = buildDeps({ ssoProvider });

    await new CompleteOidcLogin(deps).execute(VALID_INPUT);

    expect(ssoProvider.completeLoginCalls).toEqual([VALID_INPUT]);
  });

  // Restores the pre-Phase-2 observability OidcAuthenticationMethod used to
  // provide via its own injected metrics — this use case's Deps now carries
  // the equivalent hook directly.
  describe("metrics", () => {
    it.each([
      "invalid_or_expired_attempt",
      "unauthenticated",
      "domain_not_allowed",
      "email_not_verified",
      "idp_unavailable",
    ] as const)("increments loginFailures{reason:'%s'} on that ssoProvider.completeLogin failure", async (reason) => {
      const loginFailures = fakeCounter();
      const deps = buildDeps({
        ssoProvider: fakeSsoProvider({ completeLoginResult: { ok: false, reason } }),
        metrics: { loginFailures },
      });

      await new CompleteOidcLogin(deps).execute(VALID_INPUT);

      expect(loginFailures.calls).toEqual([{ value: 1, attributes: { reason } }]);
    });

    it("increments loginFailures{reason:'unauthenticated'} when the existing-identity user lookup comes back missing/inactive", async () => {
      const loginFailures = fakeCounter();
      const userRepository = fakeUserRepository({ activeUsers: [] });
      const deps = buildDeps({
        ssoProvider: fakeSsoProvider({ completeLoginResult: EXISTING_IDENTITY_RESULT }),
        userRepository,
        metrics: { loginFailures },
      });

      await new CompleteOidcLogin(deps).execute(VALID_INPUT);

      expect(loginFailures.calls).toEqual([{ value: 1, attributes: { reason: "unauthenticated" } }]);
    });

    it("increments loginFailures{reason:'idp_unavailable'} when linkProvisionedUser fails, and never increments jitProvisioned", async () => {
      const loginFailures = fakeCounter();
      const jitProvisioned = fakeCounter();
      const deps = buildDeps({
        ssoProvider: fakeSsoProvider({ completeLoginResult: NEEDS_PROVISIONING_RESULT, linkProvisionedUserResult: { ok: false, reason: "unavailable" } }),
        userRepository: fakeUserRepository({ insertResult: "echo" }),
        metrics: { loginFailures, jitProvisioned },
      });

      await new CompleteOidcLogin(deps).execute(VALID_INPUT);

      expect(loginFailures.calls).toEqual([{ value: 1, attributes: { reason: "idp_unavailable" } }]);
      expect(jitProvisioned.calls).toEqual([]);
    });

    it("increments jitProvisioned exactly once on a successful needs_provisioning login, never loginFailures", async () => {
      const loginFailures = fakeCounter();
      const jitProvisioned = fakeCounter();
      const deps = buildDeps({
        ssoProvider: fakeSsoProvider({ completeLoginResult: NEEDS_PROVISIONING_RESULT }),
        userRepository: fakeUserRepository({ insertResult: "echo" }),
        metrics: { loginFailures, jitProvisioned },
      });

      await new CompleteOidcLogin(deps).execute(VALID_INPUT);

      expect(jitProvisioned.calls).toEqual([{ value: 1, attributes: undefined }]);
      expect(loginFailures.calls).toEqual([]);
    });

    it("increments neither counter on a successful existing_identity login", async () => {
      const loginFailures = fakeCounter();
      const jitProvisioned = fakeCounter();
      const deps = buildDeps({
        ssoProvider: fakeSsoProvider({ completeLoginResult: EXISTING_IDENTITY_RESULT }),
        metrics: { loginFailures, jitProvisioned },
      });

      await new CompleteOidcLogin(deps).execute(VALID_INPUT);

      expect(loginFailures.calls).toEqual([]);
      expect(jitProvisioned.calls).toEqual([]);
    });

    it("never throws when metrics is omitted entirely", async () => {
      const deps = buildDeps({
        ssoProvider: fakeSsoProvider({ completeLoginResult: NEEDS_PROVISIONING_RESULT }),
        userRepository: fakeUserRepository({ insertResult: "echo" }),
      });

      await expect(new CompleteOidcLogin(deps).execute(VALID_INPUT)).resolves.toMatchObject({ ok: true });
    });
  });

  // ADR 0009 Gate 2 "managed" / plan-knowhow-phase-3.md Phase 4 — TWO
  // independent per-tenant gate checkpoints in this file (unlike every other
  // gated use case's single checkpoint): one right after
  // `ssoProvider.completeLogin` resolves the tenant (the input carries no
  // `tenantId` up front — see this use case's own inline comment), one right
  // before `ssoProvider.linkProvisionedUser` is called on a
  // `needs_provisioning` resolution.
  describe("managed-mode per-tenant license gate (ADR 0009 PL5)", () => {
    function fakeLicenseStatusProvider(status: LicenseStatus): Pick<LicenseStatusProvider, "getStatus"> {
      return { getStatus: async () => status };
    }

    it("existing_identity: denies BEFORE hydrating the user or minting a session when the tenant's license is disabled", async () => {
      const userRepository = fakeUserRepository({ activeUsers: [makeUser("user-1", "member")] });
      const deps = buildDeps({
        ssoProvider: fakeSsoProvider({ completeLoginResult: EXISTING_IDENTITY_RESULT }),
        userRepository,
      });
      deps.licenseStatusProvider = fakeLicenseStatusProvider({ state: "disabled", reason: "subscription_lapsed", notValidSince: new Date() });

      await expect(new CompleteOidcLogin(deps).execute(VALID_INPUT)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
      expect(userRepository.insertCalls).toEqual([]);
      expect(deps.sessionStore.insertCalls).toEqual([]);
    });

    it("needs_provisioning: denies BEFORE ssoProvider.linkProvisionedUser is called once the license goes disabled between the two checkpoints — UserRepository.insert has ALREADY happened (Design principle 4's ordering is unaffected by the gate)", async () => {
      const ssoProvider = fakeSsoProvider({ completeLoginResult: NEEDS_PROVISIONING_RESULT });
      const userRepository = fakeUserRepository({ insertResult: "echo" });
      const deps = buildDeps({ ssoProvider, userRepository });
      // The FIRST checkpoint (right after completeLogin resolves) must pass
      // for this test to reach the JIT-provisioning insert at all — only the
      // SECOND checkpoint (right before linkProvisionedUser) is under test
      // here.
      let call = 0;
      deps.licenseStatusProvider = {
        getStatus: async () => {
          call += 1;
          return call === 1 ? { state: "valid" } : { state: "disabled", reason: "expired", notValidSince: new Date() };
        },
      };

      await expect(new CompleteOidcLogin(deps).execute(VALID_INPUT)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
      expect(userRepository.insertCalls).toHaveLength(1);
      expect(ssoProvider.linkProvisionedUserCalls).toEqual([]);
      expect(deps.sessionStore.insertCalls).toEqual([]);
    });

    it("the two checkpoints are genuinely independent: a license that is valid on the first check but disabled by the second still denies before linkProvisionedUser", async () => {
      const ssoProvider = fakeSsoProvider({ completeLoginResult: NEEDS_PROVISIONING_RESULT });
      const userRepository = fakeUserRepository({ insertResult: "echo" });
      const deps = buildDeps({ ssoProvider, userRepository });
      let call = 0;
      deps.licenseStatusProvider = {
        getStatus: async () => {
          call += 1;
          return call === 1 ? { state: "valid" } : { state: "disabled", reason: "expired", notValidSince: new Date() };
        },
      };

      await expect(new CompleteOidcLogin(deps).execute(VALID_INPUT)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
      expect(userRepository.insertCalls).toHaveLength(1);
      expect(ssoProvider.linkProvisionedUserCalls).toEqual([]);
      expect(call).toBe(2);
    });

    it("delegates through both checkpoints as normal when the tenant's license is valid throughout", async () => {
      const ssoProvider = fakeSsoProvider({ completeLoginResult: NEEDS_PROVISIONING_RESULT });
      const userRepository = fakeUserRepository({ insertResult: "echo" });
      const deps = buildDeps({ ssoProvider, userRepository });
      deps.licenseStatusProvider = fakeLicenseStatusProvider({ state: "valid" });

      const result = await new CompleteOidcLogin(deps).execute(VALID_INPUT);

      expect(result.ok).toBe(true);
      expect(ssoProvider.linkProvisionedUserCalls).toHaveLength(1);
    });

    it("increments licenseGateDeniedCounter on each denial", async () => {
      const add = vi.fn();
      const deps = buildDeps({ ssoProvider: fakeSsoProvider({ completeLoginResult: EXISTING_IDENTITY_RESULT }) });
      deps.licenseStatusProvider = fakeLicenseStatusProvider({ state: "disabled", reason: "expired", notValidSince: new Date() });
      deps.licenseGateDeniedCounter = { add };

      await new CompleteOidcLogin(deps).execute(VALID_INPUT);

      expect(add).toHaveBeenCalledTimes(1);
    });
  });
});
