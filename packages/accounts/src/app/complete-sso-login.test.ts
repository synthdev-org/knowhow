// The JIT handshake: the plugin proves identity; this use case owns the user row, the invitation role,
// the identity link and the session (rule 11: accounts is the only writer of accounts.user).
import type { SsoCompleteResult } from "@knowhow/tier1-ports";
import { describe, expect, it, vi } from "vitest";

import { EmailAlreadyInUseError } from "../domain/errors.js";
import type { User } from "../domain/user.js";
import { CompleteSsoLogin } from "./complete-sso-login.js";
import { TENANT_ID, fakeSessionStore, fixedClock, fixedTokenGenerator, makeUser } from "./test-support.js";

const INPUT = { state: "st", authorizationCode: "code", redirectUri: "https://x/cb", browserBinding: "bind" };
const NEEDS: SsoCompleteResult = { ok: true, resolution: "needs_resolution", tenantId: TENANT_ID, email: "ann@acme.test", issuer: "https://idp", subject: "sub-1" };
const ANN = (over: Partial<User> = {}) => makeUser("ann", "member", { email: "ann@acme.test", passwordHash: null, ...over });

function build(opts: {
  complete?: SsoCompleteResult | Error;
  byEmail?: Array<User | null>;
  byId?: User | null;
  provision?: (tenantId: string, email: string) => Promise<User>;
  link?: { ok: true } | { ok: false; reason: "conflict" | "unavailable" };
} = {}) {
  const emails = [...(opts.byEmail ?? [null])];
  const calls: string[] = [];
  const userRepository = {
    findByEmail: vi.fn(async () => (emails.length > 1 ? emails.shift()! : (emails[0] ?? null))),
    findById: vi.fn(async () => opts.byId ?? null),
  };
  const sso = {
    completeLogin: vi.fn(async () => {
      if (opts.complete instanceof Error) throw opts.complete;
      return opts.complete ?? NEEDS;
    }),
    linkIdentity: vi.fn(async () => {
      calls.push("link");
      return opts.link ?? { ok: true as const };
    }),
    abandonLogin: vi.fn(async () => ({ ok: true as const })),
  };
  const invitationRepository = {
    provisionSsoUser: vi.fn(async (tenantId: string, email: string) => {
      calls.push("insert");
      return (opts.provision ?? (async () => ANN()))(tenantId, email);
    }),
  };
  const sessionStore = fakeSessionStore();
  const counts: Array<[string, Record<string, unknown> | undefined]> = [];
  const counter = (name: string) => ({ add: (_n: number, a?: Record<string, unknown>) => void counts.push([name, a]) });
  const directorySync = { execute: vi.fn(async (_i: { tenantId: string; userId: string }) => "synced") };
  const useCase = new CompleteSsoLogin({
    directorySync,
    sso,
    userRepository,
    invitationRepository,
    sessionStore,
    secureTokenGenerator: fixedTokenGenerator("tok"),
    clock: fixedClock(),
    sessionTtlMs: 1000,
    metrics: { loginFailures: counter("fail"), loginSuccesses: counter("ok"), jitProvisioned: counter("jit") },
  });
  return { useCase, directorySync, sso, userRepository, invitationRepository, sessionStore, calls, counts };
}

describe("CompleteSsoLogin failures from the plugin", () => {
  it.each(["invalid_or_expired_attempt", "binding_mismatch", "unauthenticated", "domain_not_allowed", "email_not_verified", "idp_unavailable"] as const)(
    "passes %s through and mints no session",
    async (reason) => {
      const t = build({ complete: { ok: false, reason } });

      await expect(t.useCase.execute(INPUT)).resolves.toEqual({ ok: false, reason });
      expect(t.sessionStore.insertCalls).toHaveLength(0);
      expect(t.counts).toContainEqual(["fail", { reason }]);
    },
  );
});

describe("CompleteSsoLogin existing_identity", () => {
  const EXISTING: SsoCompleteResult = { ok: true, resolution: "existing_identity", tenantId: TENANT_ID, userId: "ann" };

  it("mints a session for the active user and never inserts", async () => {
    const t = build({ complete: EXISTING, byId: ANN({ id: "ann" }) });

    const result = await t.useCase.execute(INPUT);

    expect(result).toMatchObject({ ok: true, token: "tok" });
    expect(t.invitationRepository.provisionSsoUser).not.toHaveBeenCalled();
    expect(t.sso.linkIdentity).not.toHaveBeenCalled();
    expect(t.sessionStore.insertCalls[0]).toMatchObject({ userId: "ann", tenantId: TENANT_ID });
  });

  it.each([["a missing user", null], ["a suspended user", ANN({ status: "suspended" })]])("refuses %s as unauthenticated", async (_n, user) => {
    const t = build({ complete: EXISTING, byId: user });

    await expect(t.useCase.execute(INPUT)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(t.sessionStore.insertCalls).toHaveLength(0);
    expect(t.counts).toEqual([["fail", { reason: "identity_user_inactive" }]]);
  });
});

describe("CompleteSsoLogin needs_resolution", () => {
  it("creates a passwordless member, links, then mints the session", async () => {
    const t = build();

    const result = await t.useCase.execute(INPUT);

    expect(result).toMatchObject({ ok: true });
    expect(t.invitationRepository.provisionSsoUser).toHaveBeenCalledWith(TENANT_ID, "ann@acme.test");
    expect(t.sso.linkIdentity).toHaveBeenCalledWith({ tenantId: TENANT_ID, userId: "ann", issuer: "https://idp", subject: "sub-1" });
    expect(t.calls).toEqual(["insert", "link"]);
    expect(t.counts).toContainEqual(["jit", undefined]);
  });

  it("links an existing active user of the tenant without inserting or claiming", async () => {
    const t = build({ byEmail: [ANN({ passwordHash: "pw" })] });

    await expect(t.useCase.execute(INPUT)).resolves.toMatchObject({ ok: true });
    expect(t.invitationRepository.provisionSsoUser).not.toHaveBeenCalled();
    expect(t.sso.linkIdentity).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a suspended user", ANN({ status: "suspended" })],
    ["a user of another tenant", ANN({ tenantId: "other-tenant" })],
  ])("refuses %s without linking or minting", async (_n, user) => {
    const t = build({ byEmail: [user] });

    await expect(t.useCase.execute(INPUT)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(t.sso.linkIdentity).not.toHaveBeenCalled();
    expect(t.sessionStore.insertCalls).toHaveLength(0);
    expect(t.counts).toEqual([["fail", { reason: "email_not_eligible" }]]);
  });

  it("converges on the winner's row when a concurrent first sign-in took the email", async () => {
    const t = build({
      byEmail: [null, ANN({ id: "winner" })],
      provision: async () => {
        throw new EmailAlreadyInUseError("ann@acme.test");
      },
    });

    const result = await t.useCase.execute(INPUT);

    expect(result).toMatchObject({ ok: true });
    expect(t.sso.linkIdentity).toHaveBeenCalledWith(expect.objectContaining({ userId: "winner" }));
    expect(t.counts.find(([n]) => n === "jit")).toBeUndefined();
  });

  it("hands the role decision to the repository: the user it returns is the one linked and signed in", async () => {
    const t = build({ provision: async () => ANN({ id: "invited-admin", role: "admin" }) });

    const result = await t.useCase.execute(INPUT);

    expect(t.sso.linkIdentity).toHaveBeenCalledWith(expect.objectContaining({ userId: "invited-admin" }));
    expect(t.sessionStore.insertCalls[0]).toMatchObject({ userId: "invited-admin" });
    expect(result).toMatchObject({ ok: true, role: "admin" });
  });

  it("a failed link leaves no session, and the retry converges via the existing passwordless user", async () => {
    const first = build({ link: { ok: false, reason: "unavailable" } });

    await expect(first.useCase.execute(INPUT)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(first.sessionStore.insertCalls).toHaveLength(0);
    expect(first.invitationRepository.provisionSsoUser).toHaveBeenCalledTimes(1);
    expect(first.counts).toContainEqual(["fail", { reason: "link_unavailable" }]);

    // The retry finds the user the first attempt created.
    const retry = build({ byEmail: [ANN()] });
    await expect(retry.useCase.execute(INPUT)).resolves.toMatchObject({ ok: true });
    expect(retry.invitationRepository.provisionSsoUser).not.toHaveBeenCalled();
  });

  it("maps a link conflict (identity already tied to another user) to unauthenticated", async () => {
    const t = build({ byEmail: [ANN()], link: { ok: false, reason: "conflict" } });

    await expect(t.useCase.execute(INPUT)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(t.sessionStore.insertCalls).toHaveLength(0);
    expect(t.counts).toEqual([["fail", { reason: "identity_conflict" }]]);
  });

  it("propagates an unexpected provisioning failure rather than minting a session", async () => {
    const t = build({
      provision: async () => {
        throw new Error("db down");
      },
    });

    await expect(t.useCase.execute(INPUT)).rejects.toThrow("db down");
    expect(t.sessionStore.insertCalls).toHaveLength(0);
  });
});

describe("CompleteSsoLogin.abandon", () => {
  it("reports whether the plugin ended the attempt", async () => {
    const t = build();
    await expect(t.useCase.abandon({ state: "s", browserBinding: null })).resolves.toBe(true);

    t.sso.abandonLogin.mockResolvedValueOnce({ ok: false } as never);
    await expect(t.useCase.abandon({ state: "s", browserBinding: null })).resolves.toBe(false);
  });
});

describe("CompleteSsoLogin directory sync (G5)", () => {
  const EXISTING: SsoCompleteResult = { ok: true, resolution: "existing_identity", tenantId: TENANT_ID, userId: "ann" };

  it("syncs the signed-in user's directory groups after the session is minted, for an existing and a first sign-in", async () => {
    const a = build({ complete: EXISTING, byId: ANN({ id: "ann" }) });
    await a.useCase.execute(INPUT);
    expect(a.directorySync.execute).toHaveBeenCalledWith({ tenantId: TENANT_ID, userId: "ann" });
    const b = build();
    await b.useCase.execute(INPUT);
    expect(b.directorySync.execute).toHaveBeenCalledTimes(1);
  });

  it("never syncs a refused sign-in (no session, no directory call)", async () => {
    const a = build({ complete: { ok: false, reason: "idp_unavailable" } });
    await a.useCase.execute(INPUT);
    const b = build({ complete: EXISTING, byId: ANN({ status: "suspended" }) });
    await b.useCase.execute(INPUT);
    expect(a.directorySync.execute).not.toHaveBeenCalled();
    expect(b.directorySync.execute).not.toHaveBeenCalled();
  });
});
