// Unit test for CompleteOidcLogin (rule-testing rule 4). Covers R8's
// callback-time half (unrecognized/already-consumed/expired state rejected
// before any exchange is attempted) and R9/R10/R11's flip-side/R13 wiring —
// the actual authentication branches themselves are OidcAuthenticationMethod's
// own test file's concern (oidc-authentication-method.test.ts); this file
// fakes that port entirely.

import { describe, expect, it, vi } from "vitest";

import type { AuthCredential, AuthenticationMethod, AuthOutcome } from "../domain/authentication-method.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { OidcLoginAttempt } from "../domain/oidc-login-attempt.js";
import type { OidcLoginAttemptRepository } from "../domain/oidc-login-attempt-repository.js";
import { CompleteOidcLogin } from "./complete-oidc-login.js";
import { NOW, TENANT_ID, fixedClock, fixedTokenGenerator, fakeSessionStore } from "./test-support.js";

const VALID_ATTEMPT: OidcLoginAttempt = {
  id: "attempt-1",
  tenantId: TENANT_ID,
  stateHash: hashOpaqueToken("real-state").toString("hex"),
  pkceVerifier: "verifier-1",
  nonce: "nonce-1",
  browserBindingHash: hashOpaqueToken("binding-1").toString("hex"),
  expiresAt: new Date(NOW.getTime() + 600_000).toISOString(),
  consumedAt: null,
  createdAt: NOW.toISOString(),
};

function fakeAttemptRepository(
  attempt: OidcLoginAttempt | null,
): Pick<OidcLoginAttemptRepository, "findByStateHash" | "markConsumed"> & { markConsumedCalls: Array<{ tenantId: string; id: string }> } {
  const markConsumedCalls: Array<{ tenantId: string; id: string }> = [];
  return {
    markConsumedCalls,
    findByStateHash: vi.fn(async () => attempt),
    markConsumed: vi.fn(async (tenantId: string, id: string) => {
      markConsumedCalls.push({ tenantId, id });
      return true;
    }),
  };
}

function fakeAuthMethod(outcome: AuthOutcome): Pick<AuthenticationMethod<"oidc">, "authenticate"> & { calls: AuthCredential[] } {
  const calls: AuthCredential[] = [];
  return {
    calls,
    authenticate: vi.fn(async (credential: Extract<AuthCredential, { kind: "oidc" }>) => {
      calls.push(credential);
      return outcome;
    }),
  };
}

const EXCHANGED = { issuer: "https://idp.test", clientId: "client-1", allowedEmailDomain: "acme.test", clientSecretCiphertext: Buffer.from("ct") };

function fakeConfigRepository(): Pick<OidcConfigRepository, "markUsedSuccessfully"> & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    markUsedSuccessfully: vi.fn(async (tenantId: string, exchangedWith: unknown) => {
      calls.push([tenantId, exchangedWith]);
    }),
  };
}

function buildUseCase(overrides: {
  attempt?: OidcLoginAttempt | null;
  outcome?: AuthOutcome;
}) {
  const loginFailures = { add: vi.fn() };
  const loginSuccesses = { add: vi.fn() };
  const oidcLoginAttemptRepository = fakeAttemptRepository(overrides.attempt === undefined ? VALID_ATTEMPT : overrides.attempt);
  const oidcAuthenticationMethod = fakeAuthMethod(overrides.outcome ?? { ok: true, exchangedWith: EXCHANGED, user: { id: "user-1", tenantId: TENANT_ID, email: "u@acme.test", passwordHash: null, role: "member", status: "active", createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() } });
  const oidcConfigRepository = fakeConfigRepository();
  const sessionStore = fakeSessionStore();
  const useCase = new CompleteOidcLogin({
    oidcLoginAttemptRepository,
    oidcAuthenticationMethod,
    oidcConfigRepository,
    sessionStore,
    secureTokenGenerator: fixedTokenGenerator("session-token"),
    clock: fixedClock(),
    sessionTtlMs: 3_600_000,
    metrics: { loginFailures, loginSuccesses },
  });
  return { useCase, oidcLoginAttemptRepository, oidcAuthenticationMethod, oidcConfigRepository, sessionStore, loginFailures, loginSuccesses };
}

describe("CompleteOidcLogin.abandon", () => {
  it("consumes this browser's pending attempt, and nothing else", async () => {
    const forged = buildUseCase({});
    await expect(forged.useCase.abandon("real-state", "binding-2")).resolves.toBe(false);
    expect(forged.oidcLoginAttemptRepository.markConsumedCalls).toEqual([]);

    const own = buildUseCase({});
    await expect(own.useCase.abandon("real-state", "binding-1")).resolves.toBe(true);
    expect(own.oidcLoginAttemptRepository.markConsumedCalls).toEqual([{ tenantId: TENANT_ID, id: "attempt-1" }]);
  });
});

describe("CompleteOidcLogin.execute", () => {
  it("counts a completed sign-in, and nothing for a refused one", async () => {
    const input = { browserBinding: "binding-1", state: "real-state", authorizationCode: "code", redirectUri: "https://x/callback" };
    const ok = buildUseCase({});
    await ok.useCase.execute(input);
    expect(ok.loginSuccesses.add).toHaveBeenCalledExactlyOnceWith(1);

    const refused = buildUseCase({ outcome: { ok: false, reason: "idp_unavailable" } });
    await refused.useCase.execute(input);
    expect(refused.loginSuccesses.add).not.toHaveBeenCalled();
  });

  it("R8: a callback that loses the consume race never reaches the IdP, and is not counted as abandoned", async () => {
    const { useCase, oidcLoginAttemptRepository, oidcAuthenticationMethod } = buildUseCase({});
    vi.mocked(oidcLoginAttemptRepository.markConsumed).mockResolvedValue(false);

    await expect(useCase.abandon("real-state", "binding-1")).resolves.toBe(false);
    await expect(useCase.execute({ browserBinding: "binding-1", state: "real-state", authorizationCode: "code", redirectUri: "https://x/callback" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_attempt",
    });
    expect(oidcAuthenticationMethod.calls).toEqual([]);
  });

  it("R8: an unrecognized state is rejected before any exchange is attempted", async () => {
    const { useCase, oidcAuthenticationMethod } = buildUseCase({ attempt: null });

    await expect(useCase.execute({ browserBinding: "binding-1", state: "unknown-state", authorizationCode: "code", redirectUri: "https://x/callback" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_attempt",
    });
    expect(oidcAuthenticationMethod.calls).toEqual([]);
  });

  it("R8: an already-consumed state is rejected", async () => {
    const { useCase } = buildUseCase({ attempt: { ...VALID_ATTEMPT, consumedAt: NOW.toISOString() } });

    await expect(useCase.execute({ browserBinding: "binding-1", state: "real-state", authorizationCode: "code", redirectUri: "https://x/callback" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_attempt",
    });
  });

  it("R8: an expired attempt is rejected", async () => {
    const { useCase } = buildUseCase({ attempt: { ...VALID_ATTEMPT, expiresAt: new Date(NOW.getTime() - 1000).toISOString() } });

    await expect(useCase.execute({ browserBinding: "binding-1", state: "real-state", authorizationCode: "code", redirectUri: "https://x/callback" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_attempt",
    });
  });

  it.each([
    ["no cookie", undefined, VALID_ATTEMPT],
    ["another browser's secret", "binding-2", VALID_ATTEMPT],
    ["a pre-0008 attempt with no nonce", "binding-1", { ...VALID_ATTEMPT, nonce: null }],
    ["a pre-0008 attempt with no binding", "binding-1", { ...VALID_ATTEMPT, browserBindingHash: null }],
  ])("D5: %s is rejected without consuming the attempt or calling the IdP", async (_name, browserBinding, attempt) => {
    const { useCase, oidcLoginAttemptRepository, oidcAuthenticationMethod, loginFailures } = buildUseCase({ attempt });

    await expect(useCase.execute({ browserBinding, state: "real-state", authorizationCode: "code", redirectUri: "https://x/callback" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_attempt",
    });
    expect(oidcLoginAttemptRepository.markConsumedCalls).toEqual([]);
    expect(oidcAuthenticationMethod.calls).toEqual([]);
    expect(loginFailures.add).toHaveBeenCalledWith(1, { reason: "binding_mismatch" });
  });

  it("marks the attempt consumed BEFORE attempting the exchange, and builds the AuthCredential from the resolved attempt (never caller input)", async () => {
    const { useCase, oidcLoginAttemptRepository, oidcAuthenticationMethod } = buildUseCase({});

    await useCase.execute({ browserBinding: "binding-1", state: "real-state", authorizationCode: "code-from-idp", redirectUri: "https://x/callback" });

    expect(oidcLoginAttemptRepository.markConsumedCalls).toEqual([{ tenantId: TENANT_ID, id: "attempt-1" }]);
    expect(oidcAuthenticationMethod.calls).toEqual([
      {
        kind: "oidc",
        tenantId: TENANT_ID, // from the ATTEMPT, never re-derived from caller input
        authorizationCode: "code-from-idp",
        redirectUri: "https://x/callback",
        pkceVerifier: "verifier-1", // from the ATTEMPT
        nonce: "nonce-1",
      },
    ]);
  });

  it.each([
    ["domain_not_allowed", "domain_not_allowed"],
    ["email_not_verified", "email_not_verified"],
    ["idp_unavailable", "idp_unavailable"],
  ] as const)("R9/R10: AuthOutcome reason '%s' passes through unchanged, mints no session", async (outcomeReason, expected) => {
    const { useCase, sessionStore } = buildUseCase({ outcome: { ok: false, reason: outcomeReason } });

    await expect(useCase.execute({ browserBinding: "binding-1", state: "real-state", authorizationCode: "code", redirectUri: "https://x/callback" })).resolves.toEqual({
      ok: false,
      reason: expected,
    });
    expect(sessionStore.insertCalls).toEqual([]);
  });

  it("a suspended/gone linked user (AuthOutcome unauthenticated) collapses to unauthenticated here too", async () => {
    const { useCase } = buildUseCase({ outcome: { ok: false, reason: "unauthenticated" } });

    await expect(useCase.execute({ browserBinding: "binding-1", state: "real-state", authorizationCode: "code", redirectUri: "https://x/callback" })).resolves.toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it("on success: mints a session via the shared mintSession path and flips has_been_used_successfully for the configuration exchanged", async () => {
    const { useCase, sessionStore, oidcConfigRepository } = buildUseCase({});

    const result = await useCase.execute({ browserBinding: "binding-1", state: "real-state", authorizationCode: "code", redirectUri: "https://x/callback" });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.token).toBe("session-token");
    }
    expect(sessionStore.insertCalls).toHaveLength(1);
    expect(oidcConfigRepository.calls).toEqual([[TENANT_ID, EXCHANGED]]);
  });

  it("R11: a sign-in that does not prove the domain works mints a session but leaves the config untested", async () => {
    const { useCase, oidcConfigRepository } = buildUseCase({ outcome: { ok: true, user: { id: "user-1", tenantId: TENANT_ID, email: "u@other.test", passwordHash: null, role: "member", status: "active", createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() } } });

    const result = await useCase.execute({ browserBinding: "binding-1", state: "real-state", authorizationCode: "code", redirectUri: "https://x/callback" });

    expect(result.ok).toBe(true);
    expect(oidcConfigRepository.calls).toEqual([]);
  });
});
