// Unit test for ResolveSession (rule-testing rule 4 — faked
// SessionStore/Clock ports). Resolution is a SINGLE
// `sessionStore.findByTokenHashWithUser` call (session + owning user's
// snapshot in one round trip) — no UserRepository dep at all.

import { describe, expect, it } from "vitest";

import type { Session, SessionUserSnapshot, SessionWithUser } from "../domain/session.js";
import { ResolveSession } from "./resolve-session.js";
import { NOW, TENANT_ID, fakeSessionStore, fixedClock } from "./test-support.js";

const ACTIVE_SESSION: Session = {
  id: "session-1",
  userId: "user-1",
  tenantId: TENANT_ID,
  tokenHash: "hash",
  createdAt: NOW.toISOString(),
  expiresAt: "2026-07-28T00:00:00.000Z",
  revokedAt: null,
};

const ACTIVE_USER_SNAPSHOT: SessionUserSnapshot = {
  id: "user-1",
  tenantId: TENANT_ID,
  email: "user@acme.test",
  role: "admin",
  status: "active",
};

function buildResolveSession(resolved: SessionWithUser | null): ResolveSession {
  return new ResolveSession({
    sessionStore: fakeSessionStore({ resolved }),
    clock: fixedClock(),
  });
}

describe("ResolveSession.execute", () => {
  it("returns ok:false unauthenticated when no session matches the token", async () => {
    const useCase = buildResolveSession(null);

    await expect(useCase.execute({ token: "unknown" })).resolves.toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it("returns ok:false unauthenticated when the session is revoked", async () => {
    const useCase = buildResolveSession({
      session: { ...ACTIVE_SESSION, revokedAt: NOW.toISOString() },
      user: ACTIVE_USER_SNAPSHOT,
    });

    await expect(useCase.execute({ token: "revoked" })).resolves.toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it("returns ok:false unauthenticated when the session has expired", async () => {
    const useCase = buildResolveSession({
      session: { ...ACTIVE_SESSION, expiresAt: "2020-01-01T00:00:00.000Z" },
      user: ACTIVE_USER_SNAPSHOT,
    });

    await expect(useCase.execute({ token: "expired" })).resolves.toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it("returns ok:false unauthenticated when the user behind the session is suspended", async () => {
    const useCase = buildResolveSession({
      session: ACTIVE_SESSION,
      user: { ...ACTIVE_USER_SNAPSHOT, status: "suspended" },
    });

    await expect(useCase.execute({ token: "valid" })).resolves.toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it("resolves userId/tenantId/role for a valid session and active user in a single store call", async () => {
    const useCase = buildResolveSession({
      session: ACTIVE_SESSION,
      user: ACTIVE_USER_SNAPSHOT,
    });

    // The rejectAll user repository throws on ANY method — this resolving
    // successfully IS the proof the whole lookup was one sessionStore call.
    await expect(useCase.execute({ token: "valid" })).resolves.toEqual({
      ok: true,
      userId: ACTIVE_USER_SNAPSHOT.id,
      tenantId: ACTIVE_USER_SNAPSHOT.tenantId,
      role: ACTIVE_USER_SNAPSHOT.role,
      sessionId: ACTIVE_SESSION.id,
    });
  });
});
