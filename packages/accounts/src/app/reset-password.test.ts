// Unit test for ResetPassword (rule-testing rule 4 — faked ports). Covers
// spec-accounts.md's required branches: single-use (already-used token),
// expired token, and that a successful reset calls
// sessionStore.revokeAllForUser — plus the module-wide password policy
// (domain/password-policy.ts, same floor as registration) and the
// defense-in-depth suspended-user gate (a non-active user's pending token
// collapses into the same invalid_or_expired_token outcome).

import { describe, expect, it } from "vitest";

import { ValidationError } from "../domain/errors.js";
import type { PasswordReset } from "../domain/password-reset.js";
import { ResetPassword } from "./reset-password.js";
import {
  NOW,
  TENANT_ID,
  fakePasswordHasher,
  fakePasswordResetRepository,
  fakeSessionStore,
  fakeUserRepository,
  fixedClock,
  makeUser,
} from "./test-support.js";

const PENDING_RESET: PasswordReset = {
  id: "reset-1",
  tenantId: TENANT_ID,
  userId: "user-1",
  tokenHash: "hash",
  status: "pending",
  expiresAt: "2026-07-28T00:00:00.000Z",
  createdAt: NOW.toISOString(),
};

describe("ResetPassword.execute", () => {
  it("rejects an empty new password with ValidationError before consulting any port (same policy as registration)", async () => {
    const passwordResetRepository = fakePasswordResetRepository({ byTokenHash: PENDING_RESET });
    const userRepository = fakeUserRepository({ activeUsers: [makeUser("user-1", "member")] });
    const useCase = new ResetPassword({
      passwordResetRepository,
      userRepository,
      passwordHasher: fakePasswordHasher(),
      sessionStore: fakeSessionStore(),
      clock: fixedClock(),
    });

    await expect(useCase.execute({ token: "valid", newPassword: "" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(userRepository.passwordUpdates).toEqual([]);
    expect(passwordResetRepository.markUsedCalls).toEqual([]);
  });

  it("rejects a new password shorter than the module-wide minimum with ValidationError", async () => {
    const userRepository = fakeUserRepository({ activeUsers: [makeUser("user-1", "member")] });
    const useCase = new ResetPassword({
      passwordResetRepository: fakePasswordResetRepository({ byTokenHash: PENDING_RESET }),
      userRepository,
      passwordHasher: fakePasswordHasher(),
      sessionStore: fakeSessionStore(),
      clock: fixedClock(),
    });

    await expect(useCase.execute({ token: "valid", newPassword: "short7c" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(userRepository.passwordUpdates).toEqual([]);
  });

  it("returns invalid_or_expired_token for a suspended user's pending token, rewriting nothing (defense-in-depth)", async () => {
    const passwordResetRepository = fakePasswordResetRepository({ byTokenHash: PENDING_RESET });
    const userRepository = fakeUserRepository({
      activeUsers: [makeUser("user-1", "member", { status: "suspended" })],
    });
    const sessionStore = fakeSessionStore();
    const useCase = new ResetPassword({
      passwordResetRepository,
      userRepository,
      passwordHasher: fakePasswordHasher(),
      sessionStore,
      clock: fixedClock(),
    });

    await expect(useCase.execute({ token: "valid", newPassword: "new-password" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_token",
    });
    expect(userRepository.passwordUpdates).toEqual([]);
    expect(passwordResetRepository.markUsedCalls).toEqual([]);
    expect(sessionStore.revokedForUsers).toEqual([]);
  });

  it("returns invalid_or_expired_token for a no-op / unknown token", async () => {
    const useCase = new ResetPassword({
      passwordResetRepository: fakePasswordResetRepository(),
      userRepository: fakeUserRepository(),
      passwordHasher: fakePasswordHasher(),
      sessionStore: fakeSessionStore(),
      clock: fixedClock(),
    });

    await expect(useCase.execute({ token: "unknown", newPassword: "new-password" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_token",
    });
  });

  it("returns invalid_or_expired_token for an already-used (single-use) token", async () => {
    const useCase = new ResetPassword({
      passwordResetRepository: fakePasswordResetRepository({
        byTokenHash: { ...PENDING_RESET, status: "used" },
      }),
      userRepository: fakeUserRepository(),
      passwordHasher: fakePasswordHasher(),
      sessionStore: fakeSessionStore(),
      clock: fixedClock(),
    });

    await expect(useCase.execute({ token: "used", newPassword: "new-password" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_token",
    });
  });

  it("returns invalid_or_expired_token for an expired token", async () => {
    const useCase = new ResetPassword({
      passwordResetRepository: fakePasswordResetRepository({
        byTokenHash: { ...PENDING_RESET, expiresAt: "2020-01-01T00:00:00.000Z" },
      }),
      userRepository: fakeUserRepository(),
      passwordHasher: fakePasswordHasher(),
      sessionStore: fakeSessionStore(),
      clock: fixedClock(),
    });

    await expect(useCase.execute({ token: "expired", newPassword: "new-password" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_token",
    });
  });

  it("R13/R14: resets password successfully for a JIT-provisioned user who has never had one (passwordHash: null) — the stated recovery path for reachability after SSO is disabled for that tenant", async () => {
    const passwordResetRepository = fakePasswordResetRepository({ byTokenHash: PENDING_RESET });
    const userRepository = fakeUserRepository({
      activeUsers: [makeUser("user-1", "member", { passwordHash: null })],
    });
    const sessionStore = fakeSessionStore();
    const useCase = new ResetPassword({
      passwordResetRepository,
      userRepository,
      passwordHasher: fakePasswordHasher(),
      sessionStore,
      clock: fixedClock(),
    });

    await expect(useCase.execute({ token: "valid", newPassword: "new-password" })).resolves.toEqual({ ok: true });

    // The gate is `user.status !== "active"` (reset-password.ts) — a null
    // passwordHash is not itself a barrier, since ResetPassword's whole job
    // is to REPLACE the hash, not compare against the existing one.
    expect(userRepository.passwordUpdates).toEqual([
      { tenantId: TENANT_ID, id: "user-1", passwordHash: "hashed:new-password" },
    ]);
    expect(sessionStore.revokedForUsers).toEqual(["user-1"]);
  });

  it("updates the password, marks the token used, and revokes all sessions on success", async () => {
    const passwordResetRepository = fakePasswordResetRepository({ byTokenHash: PENDING_RESET });
    // The target user must exist and be active — ResetPassword now confirms
    // that (defense-in-depth) before rewriting the hash.
    const userRepository = fakeUserRepository({ activeUsers: [makeUser("user-1", "member")] });
    const sessionStore = fakeSessionStore();
    const useCase = new ResetPassword({
      passwordResetRepository,
      userRepository,
      passwordHasher: fakePasswordHasher(),
      sessionStore,
      clock: fixedClock(),
    });

    await expect(useCase.execute({ token: "valid", newPassword: "new-password" })).resolves.toEqual({ ok: true });

    expect(userRepository.passwordUpdates).toEqual([
      { tenantId: TENANT_ID, id: "user-1", passwordHash: "hashed:new-password" },
    ]);
    expect(passwordResetRepository.markUsedCalls).toEqual([{ tenantId: TENANT_ID, id: "reset-1" }]);
    expect(sessionStore.revokedForUsers).toEqual(["user-1"]);
  });
});
