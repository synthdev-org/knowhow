// Unit test for Logout (rule-testing rule 4 — faked SessionStore port).

import { describe, expect, it } from "vitest";

import { Logout } from "./logout.js";
import { fakeSessionStore } from "./test-support.js";

describe("Logout.execute", () => {
  it("revokes the given session for the given tenant", async () => {
    const sessionStore = fakeSessionStore();
    const useCase = new Logout({ sessionStore });

    await useCase.execute({ tenantId: "t-1", sessionId: "session-1" });

    expect(sessionStore.revokeCalls).toEqual([{ tenantId: "t-1", sessionId: "session-1" }]);
  });

  it("is idempotent — revoking an already-revoked session never throws", async () => {
    // The fake's revoke is a silent no-op for an already-revoked/unknown
    // session, mirroring the port's idempotency contract.
    const useCase = new Logout({ sessionStore: fakeSessionStore() });

    await expect(useCase.execute({ tenantId: "t-1", sessionId: "already-revoked" })).resolves.toBeUndefined();
  });
});
