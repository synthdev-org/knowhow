// Unit test for the Phase 1 (R2) claim: `Login` and `AcceptInvitation` mint
// sessions via ONE shared implementation, not two copies of the same
// token-generate/hash/`sessionStore.insert` logic. Asserted via a spy on
// `session-issuer.ts`'s own exported `mintSession` — an interaction-focused
// test, sanctioned explicitly for this case by
// docs/plans/plan-sso-delivery.md's Phase 1 "Tests" subsection ("acceptable
// as an interaction-focused test per rule-testing.md rule 2's 'the
// interaction itself is the contract' exception, since R2's entire claim is
// call-site consolidation") and `docs/rules/rule-testing.md` rule 2's own
// carve-out.

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Invitation } from "../domain/invitation.js";
import type { User } from "../domain/user.js";
import { AcceptInvitation } from "./accept-invitation.js";
import { Login } from "./login.js";
import * as sessionIssuer from "./session-issuer.js";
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
  id: "user-2",
  tenantId: TENANT_ID,
  email: "invitee@acme.test",
  passwordHash: "hashed:chosen-password",
  role: "member",
  status: "active",
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
};

describe("mintSession (R2 — single shared session-issuing path)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is invoked, via the same module-level function reference, by both Login and AcceptInvitation on success", async () => {
    const mintSessionSpy = vi.spyOn(sessionIssuer, "mintSession");

    const login = new Login({
      userRepository: fakeUserRepository({ byEmail: ACTIVE_USER }),
      passwordHasher: fakePasswordHasher({ verifyResult: true }),
      sessionStore: fakeSessionStore(),
      secureTokenGenerator: fixedTokenGenerator("login-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });
    const loginResult = await login.execute({ email: ACTIVE_USER.email, password: "correct" });
    expect(loginResult.ok).toBe(true);

    const acceptInvitation = new AcceptInvitation({
      invitationRepository: fakeInvitationRepository({ byTokenHash: PENDING_INVITATION }),
      userRepository: fakeUserRepository({ insertResult: CREATED_USER }),
      sessionStore: fakeSessionStore(),
      passwordHasher: fakePasswordHasher(),
      secureTokenGenerator: fixedTokenGenerator("invite-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });
    const acceptResult = await acceptInvitation.execute({ token: "valid", password: "chosen-password" });
    expect(acceptResult.ok).toBe(true);

    // Both call sites went through the SAME function reference — not two
    // independent copies of the same token-mint/hash/insert logic.
    expect(mintSessionSpy).toHaveBeenCalledTimes(2);
    expect(mintSessionSpy).toHaveBeenNthCalledWith(1, ACTIVE_USER, expect.objectContaining({ sessionTtlMs: 3_600_000 }));
    expect(mintSessionSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: CREATED_USER.id }),
      expect.objectContaining({ sessionTtlMs: 3_600_000 }),
    );
  });

  it("directly: mints a session by generating a token, hashing it, and inserting via SessionStore", async () => {
    const sessionStore = fakeSessionStore();

    const result = await sessionIssuer.mintSession(ACTIVE_USER, {
      sessionStore,
      secureTokenGenerator: fixedTokenGenerator("raw-token"),
      clock: fixedClock(),
      sessionTtlMs: 3_600_000,
    });

    expect(result.token).toBe("raw-token");
    expect(sessionStore.insertCalls).toHaveLength(1);
    expect(sessionStore.insertCalls[0]?.userId).toBe(ACTIVE_USER.id);
    expect(sessionStore.insertCalls[0]?.tenantId).toBe(ACTIVE_USER.tenantId);
    // The raw token is never itself stored — only its hash is.
    expect(sessionStore.insertCalls[0]?.tokenHash.toString("hex")).not.toContain("raw-token");
    expect(sessionStore.insertCalls[0]?.expiresAt).toBe(new Date(NOW.getTime() + 3_600_000).toISOString());
    expect(result.session.userId).toBe(ACTIVE_USER.id);
  });
});
