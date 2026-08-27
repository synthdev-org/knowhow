// Unit test for AcceptInvitation (rule-testing rule 4 — faked ports).
// Covers spec-accounts.md's required branches: expired token, revoked/
// non-pending token, and EmailAlreadyInUseError propagating from
// userRepository.insert without the invitation being marked accepted — plus
// the module-wide password policy (domain/password-policy.ts): an invitee
// choosing an empty/too-short password is rejected exactly like a
// registrant, before any port is touched.

import { describe, expect, it } from "vitest";

import { EmailAlreadyInUseError, ValidationError } from "../domain/errors.js";
import type { Invitation } from "../domain/invitation.js";
import type { User } from "../domain/user.js";
import { AcceptInvitation } from "./accept-invitation.js";
import {
  NOW,
  TENANT_ID,
  fakeInvitationRepository,
  fakePasswordHasher,
  fakeSessionStore,
  fakeUserRepository,
  fixedClock,
  fixedTokenGenerator,
} from "./test-support.js";

const PENDING_INVITATION: Invitation = {
  id: "invitation-1",
  tenantId: TENANT_ID,
  email: "invitee@acme.test",
  role: "member",
  invitedByUserId: "admin-1",
  tokenHash: "hash",
  status: "pending",
  expiresAt: "2026-07-28T00:00:00.000Z",
  createdAt: NOW.toISOString(),
};

const CREATED_USER: User = {
  id: "user-1",
  tenantId: TENANT_ID,
  email: "invitee@acme.test",
  passwordHash: "hashed:chosen-password",
  role: "member",
  status: "active",
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
};

describe("AcceptInvitation.execute", () => {
  it("rejects an empty password with ValidationError before creating any user (same policy as registration)", async () => {
    const invitationRepository = fakeInvitationRepository({ byTokenHash: PENDING_INVITATION });
    const userRepository = fakeUserRepository({ insertResult: CREATED_USER });
    const useCase = new AcceptInvitation({
      invitationRepository,
      userRepository,
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    await expect(useCase.execute({ token: "valid", password: "" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(userRepository.insertCalls).toEqual([]);
    expect(invitationRepository.statusUpdates).toEqual([]);
  });

  it("rejects a password shorter than the module-wide minimum with ValidationError", async () => {
    const userRepository = fakeUserRepository({ insertResult: CREATED_USER });
    const useCase = new AcceptInvitation({
      invitationRepository: fakeInvitationRepository({ byTokenHash: PENDING_INVITATION }),
      userRepository,
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    await expect(useCase.execute({ token: "valid", password: "short7c" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(userRepository.insertCalls).toEqual([]);
  });

  it("returns invalid_or_expired_token when no invitation matches the token", async () => {
    const useCase = new AcceptInvitation({
      invitationRepository: fakeInvitationRepository(),
      userRepository: fakeUserRepository({ insertResult: CREATED_USER }),
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    await expect(useCase.execute({ token: "unknown", password: "chosen-password" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_token",
    });
  });

  it("returns invalid_or_expired_token for an expired invitation", async () => {
    const useCase = new AcceptInvitation({
      invitationRepository: fakeInvitationRepository({
        byTokenHash: { ...PENDING_INVITATION, expiresAt: "2020-01-01T00:00:00.000Z" },
      }),
      userRepository: fakeUserRepository({ insertResult: CREATED_USER }),
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    await expect(useCase.execute({ token: "expired", password: "chosen-password" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_token",
    });
  });

  it("returns invalid_or_expired_token for a revoked (non-pending) invitation", async () => {
    const useCase = new AcceptInvitation({
      invitationRepository: fakeInvitationRepository({
        byTokenHash: { ...PENDING_INVITATION, status: "revoked" },
      }),
      userRepository: fakeUserRepository({ insertResult: CREATED_USER }),
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    await expect(useCase.execute({ token: "revoked", password: "chosen-password" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_token",
    });
  });

  it("does NOT treat an invitation as expired exactly at its expiry instant (boundary: strictly-less-than, not less-or-equal)", async () => {
    const useCase = new AcceptInvitation({
      invitationRepository: fakeInvitationRepository({
        byTokenHash: { ...PENDING_INVITATION, expiresAt: NOW.toISOString() },
      }),
      userRepository: fakeUserRepository({ insertResult: CREATED_USER }),
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    const result = await useCase.execute({ token: "valid", password: "chosen-password" });

    expect(result.ok).toBe(true);
  });

  it("propagates EmailAlreadyInUseError and leaves the invitation NOT marked accepted", async () => {
    const invitationRepository = fakeInvitationRepository({ byTokenHash: PENDING_INVITATION });
    const useCase = new AcceptInvitation({
      invitationRepository,
      userRepository: fakeUserRepository({
        insertResult: () => {
          throw new EmailAlreadyInUseError("invitee@acme.test");
        },
      }),
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    await expect(useCase.execute({ token: "valid", password: "chosen-password" })).rejects.toBeInstanceOf(
      EmailAlreadyInUseError,
    );
    expect(invitationRepository.statusUpdates).toEqual([]);
  });

  it("creates the user, marks the invitation accepted, and issues a session on success", async () => {
    const invitationRepository = fakeInvitationRepository({ byTokenHash: PENDING_INVITATION });
    const userRepository = fakeUserRepository({ insertResult: CREATED_USER });
    const sessionStore = fakeSessionStore();
    const useCase = new AcceptInvitation({
      invitationRepository,
      userRepository,
      sessionStore,
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    const result = await useCase.execute({ token: "valid", password: "chosen-password" });

    expect(result).toEqual({
      ok: true,
      token: "session-token",
      session: {
        id: "session-1",
        userId: CREATED_USER.id,
        tenantId: CREATED_USER.tenantId,
        tokenHash: expect.any(String),
        createdAt: NOW.toISOString(),
        expiresAt: expect.any(String),
        revokedAt: null,
      },
    });
    expect(invitationRepository.statusUpdates).toEqual([
      { tenantId: TENANT_ID, id: "invitation-1", status: "accepted" },
    ]);
    // Kills an ObjectLiteral mutant that would replace this call's argument
    // object with `{}` — the invitation's own tenant/email/role must flow
    // through to the created user row, plus the freshly hashed password.
    expect(userRepository.insertCalls).toEqual([
      {
        tenantId: PENDING_INVITATION.tenantId,
        email: PENDING_INVITATION.email,
        passwordHash: "hashed:chosen-password",
        role: PENDING_INVITATION.role,
      },
    ]);
    // Kills an ArithmeticOperator mutant on `now + sessionTtlMs` (e.g. a
    // `+` -> `-` swap) — the session must expire strictly `sessionTtlMs`
    // milliseconds after `clock.now()`, not before it.
    expect(sessionStore.insertCalls[0]?.expiresAt).toBe(
      new Date(NOW.getTime() + 3_600_000).toISOString(),
    );
  });
});
