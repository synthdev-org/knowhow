// Unit tests for the public join use cases (rule-testing rule 4 — faked
// ports). docs/plans/plan-first-run.md Phase 3: each refusal and its order.

import { describe, expect, it } from "vitest";

import { EmailAlreadyInUseError, SsoUnavailableError, ValidationError } from "../domain/errors.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { ResolvedInviteLink } from "../domain/invite-link.js";
import type { User } from "../domain/user.js";
import { JoinViaInviteLink, PreviewInviteLink } from "./join-via-invite-link.js";
import {
  NOW,
  TENANT_ID,
  fakeInviteLinkRepository,
  fakePasswordHasher,
  fakeSessionStore,
  fixedClock,
  fixedTokenGenerator,
} from "./test-support.js";

const LINK: ResolvedInviteLink = {
  tenantId: TENANT_ID,
  allowedEmailDomain: "acme.test",
  createdByUserId: "admin-1",
  expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
  createdAt: NOW.toISOString(),
  creatorActiveAdmin: true,
};

const MEMBER: User = {
  id: "user-1",
  tenantId: TENANT_ID,
  email: "ann@acme.test",
  passwordHash: "hashed:correct horse battery",
  role: "member",
  status: "active",
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
};

const INPUT = { token: "link-token", email: "ann@acme.test", password: "correct horse battery" };

function build(options: {
  link?: ResolvedInviteLink | null;
  joined?: User | null;
  ssoConfigured?: boolean;
  /** Successive `isSsoConfigured` answers, for a change between the two checks. */
  ssoAnswers?: Array<boolean | Error>;
}) {
  const inviteLinkRepository = fakeInviteLinkRepository({ resolved: options.link === undefined ? LINK : options.link, joined: options.joined === undefined ? MEMBER : options.joined });
  const sessionStore = fakeSessionStore();
  const passwordHasher = fakePasswordHasher();
  const deps = {
    inviteLinkRepository,
    clock: fixedClock(),
    sessionStore,
    passwordHasher,
    secureTokenGenerator: fixedTokenGenerator("session-token"),
    sessionTtlMs: 3_600_000,
    sso: options.ssoAnswers ? { isSsoConfigured: async () => { const a = options.ssoAnswers!.shift()!; if (a instanceof Error) throw a; return a; } } : options.ssoConfigured === undefined ? undefined : { isSsoConfigured: async () => options.ssoConfigured! },
  };
  return { inviteLinkRepository, sessionStore, passwordHasher, preview: new PreviewInviteLink(deps), join: new JoinViaInviteLink(deps) };
}

describe("PreviewInviteLink", () => {
  it("asks a password joiner for the stored domain", async () => {
    expect(await build({}).preview.execute({ token: "t" })).toEqual({ ok: true, method: "password", domain: "acme.test" });
  });

  it("looks the link up by the token's hash", async () => {
    const { inviteLinkRepository, preview } = build({});

    await preview.execute({ token: "t" });

    expect(inviteLinkRepository.findByTokenHash).toHaveBeenCalledWith(hashOpaqueToken("t"));
  });

  it.each([
    ["unknown or revoked", null, "not_found"],
    ["expired", { ...LINK, expiresAt: NOW.toISOString() }, "expired"],
    ["orphaned by a demoted creator", { ...LINK, creatorActiveAdmin: false }, "creator_inactive"],
    ["without a stored domain", { ...LINK, allowedEmailDomain: null }, "no_domain"],
  ])("refuses a link that is %s", async (_name, link, cause) => {
    expect(await build({ link }).preview.execute({ token: "t" })).toEqual({ ok: false, reason: "invalid_or_expired_link", cause });
  });
});

describe("JoinViaInviteLink", () => {
  it("creates a member session and hashes the password", async () => {
    const { join, sessionStore, inviteLinkRepository } = build({});

    const result = await join.execute(INPUT);

    expect(result.ok && result.session.userId).toBe("user-1");
    expect(sessionStore.insertCalls).toHaveLength(1);
    expect(inviteLinkRepository.joins[0]).toEqual({
      tenantId: TENANT_ID,
      tokenHash: hashOpaqueToken("link-token"),
      email: "ann@acme.test",
      passwordHash: "hashed:correct horse battery",
    });
  });

  it("passes no role to the repository: the role is not an input", async () => {
    const { join, inviteLinkRepository } = build({});

    await join.execute({ ...INPUT, role: "admin" } as typeof INPUT);

    expect(Object.keys(inviteLinkRepository.joins[0] ?? {})).not.toContain("role");
  });

  it("accepts the domain in any case", async () => {
    expect((await build({}).join.execute({ ...INPUT, email: "Ann@ACME.test" })).ok).toBe(true);
  });

  it.each([
    ["unknown", null, "not_found"],
    ["expired", { ...LINK, expiresAt: NOW.toISOString() }, "expired"],
    ["orphaned", { ...LINK, creatorActiveAdmin: false }, "creator_inactive"],
  ])("refuses a link that is %s with 410 reason", async (_name, link, cause) => {
    const { join, passwordHasher } = build({ link });

    expect(await join.execute(INPUT)).toEqual({ ok: false, reason: "invalid_or_expired_link", cause });
    expect(passwordHasher.hash).not.toHaveBeenCalled();
  });

  it("refuses a link with no stored domain as gone, ahead of the email check", async () => {
    const { join } = build({ link: { ...LINK, allowedEmailDomain: null } });

    expect(await join.execute({ ...INPUT, email: "ann@other.test" })).toEqual({ ok: false, reason: "invalid_or_expired_link", cause: "no_domain" });
  });

  it.each([["ann@other.test"], ["ann@acme.test.evil.com"], ["ann@sub.acme.test"], ["no-at-sign"]])("refuses the email %s outside the domain", async (email) => {
    const { join, inviteLinkRepository } = build({});

    expect(await join.execute({ ...INPUT, email })).toEqual({ ok: false, reason: "domain_not_allowed" });
    expect(inviteLinkRepository.join).not.toHaveBeenCalled();
  });

  it("checks the domain before the password", async () => {
    const { join } = build({});

    expect(await join.execute({ ...INPUT, email: "ann@other.test", password: "x" })).toEqual({ ok: false, reason: "domain_not_allowed" });
  });

  it("rejects a weak password with ValidationError before writing", async () => {
    const { join, inviteLinkRepository } = build({});

    await expect(join.execute({ ...INPUT, password: "short" })).rejects.toBeInstanceOf(ValidationError);
    expect(inviteLinkRepository.join).not.toHaveBeenCalled();
  });

  it("lets EmailAlreadyInUseError through", async () => {
    const { join, inviteLinkRepository } = build({});
    inviteLinkRepository.join = async () => {
      throw new EmailAlreadyInUseError("ann@acme.test");
    };

    await expect(join.execute(INPUT)).rejects.toBeInstanceOf(EmailAlreadyInUseError);
  });

  it("answers gone, minting no session, when a revoke wins the race under the lock", async () => {
    const { join, sessionStore } = build({ joined: null });

    expect(await join.execute(INPUT)).toEqual({ ok: false, reason: "invalid_or_expired_link", cause: "lost_race" });
    expect(sessionStore.insert).not.toHaveBeenCalled();
  });
});

describe("invite links when the tenant's SSO is configured", () => {
  it("previews method sso", async () => {
    expect(await build({ ssoConfigured: true }).preview.execute({ token: "t" })).toEqual({ ok: true, method: "sso" });
  });

  it("refuses the join with sso_required before touching the password or the repository", async () => {
    const { join, inviteLinkRepository, passwordHasher } = build({ ssoConfigured: true });

    expect(await join.execute(INPUT)).toEqual({ ok: false, reason: "sso_required" });
    expect(inviteLinkRepository.join).not.toHaveBeenCalled();
    expect(passwordHasher.hash).not.toHaveBeenCalled();
  });

  it("mints no session and reports the created account when SSO is configured between the first check and the join", async () => {
    const t = build({ ssoAnswers: [false, true] });

    expect(await t.join.execute(INPUT)).toEqual({ ok: false, reason: "joined_sign_in_required" });
    expect(t.inviteLinkRepository.join).toHaveBeenCalledTimes(1);
    expect(t.sessionStore.insertCalls).toHaveLength(0);
  });

  it("propagates the typed outage from the preview and the first join check, before any write", async () => {
    const outage = () => ({ ssoAnswers: [new SsoUnavailableError()] });

    await expect(build(outage()).preview.execute({ token: "t" })).rejects.toBeInstanceOf(SsoUnavailableError);
    const t = build(outage());
    await expect(t.join.execute(INPUT)).rejects.toBeInstanceOf(SsoUnavailableError);
    expect(t.inviteLinkRepository.join).not.toHaveBeenCalled();
  });

  it("fails closed to joined_sign_in_required, minting no session, when the post-commit check meets an outage", async () => {
    const t = build({ ssoAnswers: [false, new SsoUnavailableError()] });

    expect(await t.join.execute(INPUT)).toEqual({ ok: false, reason: "joined_sign_in_required" });
    expect(t.sessionStore.insertCalls).toHaveLength(0);
  });

  it("still refuses an unusable link as invalid, not as sso", async () => {
    expect(await build({ link: null, ssoConfigured: true }).join.execute(INPUT)).toMatchObject({ ok: false, reason: "invalid_or_expired_link" });
  });

  it("keeps the password path when SSO is not configured", async () => {
    expect(await build({ ssoConfigured: false }).preview.execute({ token: "t" })).toEqual({ ok: true, method: "password", domain: "acme.test" });
  });
});
