// Unit tests for the public join use cases (rule-testing rule 4 — faked
// ports). docs/plans/plan-first-run.md Phase 3: each refusal and its order.

import { describe, expect, it } from "vitest";

import { EmailAlreadyInUseError, ValidationError } from "../domain/errors.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { ResolvedInviteLink } from "../domain/invite-link.js";
import type { User } from "../domain/user.js";
import { JoinViaInviteLink, PreviewInviteLink } from "./join-via-invite-link.js";
import {
  NOW,
  TENANT_ID,
  fakeInviteLinkRepository,
  fakeOidcLookup,
  fakePasswordHasher,
  fakeSessionStore,
  fixedClock,
  fixedTokenGenerator,
  makeOidcConfig,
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
  oidc?: ReturnType<typeof fakeOidcLookup>;
}) {
  const inviteLinkRepository = fakeInviteLinkRepository({ resolved: options.link === undefined ? LINK : options.link, joined: options.joined === undefined ? MEMBER : options.joined });
  const sessionStore = fakeSessionStore();
  const passwordHasher = fakePasswordHasher();
  const deps = {
    inviteLinkRepository,
    clock: fixedClock(),
    oidcConfigRepository: options.oidc,
    sessionStore,
    passwordHasher,
    secureTokenGenerator: fixedTokenGenerator("session-token"),
    sessionTtlMs: 3_600_000,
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

  it("sends the holder to SSO while SSO is configured", async () => {
    const { preview } = build({ oidc: fakeOidcLookup({ own: makeOidcConfig() }) });

    expect(await preview.execute({ token: "t" })).toEqual({ ok: true, method: "sso" });
  });

  it.each([
    ["unknown or revoked", null, "not_found"],
    ["expired", { ...LINK, expiresAt: NOW.toISOString() }, "expired"],
    ["orphaned by a demoted creator", { ...LINK, creatorActiveAdmin: false }, "creator_inactive"],
    ["without a stored domain and no SSO", { ...LINK, allowedEmailDomain: null }, "no_domain"],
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

  it("refuses with sso_required while SSO is configured, creating nothing", async () => {
    const { join, inviteLinkRepository } = build({ oidc: fakeOidcLookup({ own: makeOidcConfig() }) });

    expect(await join.execute(INPUT)).toEqual({ ok: false, reason: "sso_required" });
    expect(inviteLinkRepository.join).not.toHaveBeenCalled();
  });

  it("checks the link before SSO: a dead link under SSO is still gone", async () => {
    const { join } = build({ link: null, oidc: fakeOidcLookup({ own: makeOidcConfig() }) });

    expect(await join.execute(INPUT)).toEqual({ ok: false, reason: "invalid_or_expired_link", cause: "not_found" });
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
