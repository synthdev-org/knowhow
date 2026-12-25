// Unit test for AcceptInvitation (rule-testing rule 4 — faked ports).
// Covers spec-accounts.md's required branches: expired token, revoked/
// non-pending token, a claim lost to a revoke, and EmailAlreadyInUseError
// propagating from the claim — plus
// the module-wide password policy (domain/password-policy.ts): an invitee
// choosing an empty/too-short password is rejected exactly like a
// registrant, before any port is touched.

import { describe, expect, it } from "vitest";

import { SsoUnavailableError } from "../domain/errors.js";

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
    const useCase = new AcceptInvitation({
      invitationRepository,
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    await expect(useCase.execute({ token: "valid", password: "" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(invitationRepository.accept).not.toHaveBeenCalled();
  });

  it("rejects a password shorter than the module-wide minimum with ValidationError", async () => {
    const invitationRepository = fakeInvitationRepository({ byTokenHash: PENDING_INVITATION });
    const useCase = new AcceptInvitation({
      invitationRepository,
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    await expect(useCase.execute({ token: "valid", password: "short7c" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(invitationRepository.accept).not.toHaveBeenCalled();
  });

  it("returns invalid_or_expired_token when no invitation matches the token", async () => {
    const useCase = new AcceptInvitation({
      invitationRepository: fakeInvitationRepository(),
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
        accept: () => CREATED_USER,
      }),
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    const result = await useCase.execute({ token: "valid", password: "chosen-password" });

    expect(result.ok).toBe(true);
  });

  it("returns invalid_or_expired_token, with no session, when the invitation is revoked before the claim", async () => {
    const sessionStore = fakeSessionStore();
    const useCase = new AcceptInvitation({
      invitationRepository: fakeInvitationRepository({ byTokenHash: PENDING_INVITATION, accept: () => null }),
      sessionStore,
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    await expect(useCase.execute({ token: "valid", password: "chosen-password" })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired_token",
    });
    expect(sessionStore.insertCalls).toEqual([]);
  });

  it("propagates EmailAlreadyInUseError from the claim", async () => {
    const useCase = new AcceptInvitation({
      invitationRepository: fakeInvitationRepository({
        byTokenHash: PENDING_INVITATION,
        accept: () => {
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
  });

  it("claims the invitation with the password hash and issues a session on success", async () => {
    const invitationRepository = fakeInvitationRepository({ byTokenHash: PENDING_INVITATION, accept: () => CREATED_USER });
    const sessionStore = fakeSessionStore();
    const useCase = new AcceptInvitation({
      invitationRepository,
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
    expect(invitationRepository.accept).toHaveBeenCalledWith(PENDING_INVITATION, "hashed:chosen-password");
    // Kills an ArithmeticOperator mutant on `now + sessionTtlMs` (e.g. a
    // `+` -> `-` swap) — the session must expire strictly `sessionTtlMs`
    // milliseconds after `clock.now()`, not before it.
    expect(sessionStore.insertCalls[0]?.expiresAt).toBe(
      new Date(NOW.getTime() + 3_600_000).toISOString(),
    );
  });
});

describe("AcceptInvitation SSO enforcement", () => {
  it("refuses with sso_required, leaving the invitation pending, when the tenant enforces SSO", async () => {
    const invitationRepository = fakeInvitationRepository({ byTokenHash: PENDING_INVITATION, accept: () => CREATED_USER });
    const useCase = new AcceptInvitation({
      invitationRepository,
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      sso: { isSsoEnforced: async (tenantId) => tenantId === TENANT_ID },
    });

    await expect(useCase.execute({ token: "valid", password: "chosen-password" })).resolves.toEqual({ ok: false, reason: "sso_required" });
    expect(invitationRepository.accept).not.toHaveBeenCalled();
  });

  it("propagates the typed SSO outage, leaving the invitation pending and minting no session", async () => {
    const invitationRepository = fakeInvitationRepository({ byTokenHash: PENDING_INVITATION, accept: () => CREATED_USER });
    const sessionStore = fakeSessionStore();
    const useCase = new AcceptInvitation({
      invitationRepository,
      sessionStore,
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      sso: { isSsoEnforced: async () => { throw new SsoUnavailableError(); } },
    });

    await expect(useCase.execute({ token: "valid", password: "chosen-password" })).rejects.toBeInstanceOf(SsoUnavailableError);
    expect(invitationRepository.accept).not.toHaveBeenCalled();
    expect(sessionStore.insertCalls).toHaveLength(0);
  });
  const postCommitCase = (isSsoEnforced: (t: string) => Promise<boolean>) => {
    const invitationRepository = fakeInvitationRepository({ byTokenHash: PENDING_INVITATION, accept: () => CREATED_USER });
    const sessionStore = fakeSessionStore();
    const useCase = new AcceptInvitation({
      invitationRepository,
      sessionStore,
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("session-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
      sso: { isSsoEnforced },
    });
    return { useCase, invitationRepository, sessionStore };
  };

  it("returns joined_sign_in_required with no session when SSO becomes enforced after the accept commits", async () => {
    let calls = 0;
    const { useCase, invitationRepository, sessionStore } = postCommitCase(async () => ++calls > 1);

    await expect(useCase.execute({ token: "valid", password: "chosen-password" })).resolves.toEqual({ ok: false, reason: "joined_sign_in_required" });
    expect(invitationRepository.accept).toHaveBeenCalledTimes(1);
    expect(sessionStore.insertCalls).toHaveLength(0);
  });

  it("fails closed to joined_sign_in_required when the post-commit SSO check is unavailable", async () => {
    let calls = 0;
    const { useCase, sessionStore } = postCommitCase(async () => {
      if (++calls > 1) {
        throw new SsoUnavailableError();
      }
      return false;
    });

    await expect(useCase.execute({ token: "valid", password: "chosen-password" })).resolves.toEqual({ ok: false, reason: "joined_sign_in_required" });
    expect(sessionStore.insertCalls).toHaveLength(0);
  });
});
