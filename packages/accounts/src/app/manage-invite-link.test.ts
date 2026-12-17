// Unit tests for the invite-link management use cases (rule-testing rule 4 —
// faked ports). docs/plans/plan-first-run.md Phase 3, Q1/Q9/Q12.

import { describe, expect, it } from "vitest";

import { ForbiddenError, ValidationError } from "../domain/errors.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import { INVITE_LINK_TTL_MS } from "../domain/invite-link.js";
import { CreateInviteLink, GetInviteLinkStatus, RevokeInviteLink } from "./manage-invite-link.js";
import {
  NOW,
  TENANT_ID,
  fakeInviteLinkRepository,
  fakeOidcLookup,
  fixedClock,
  fixedTokenGenerator,
  makeOidcConfig,
} from "./test-support.js";

const ADMIN = { actingUserId: "admin-1", actingRole: "admin" as const, tenantId: TENANT_ID };

function buildCreate(oidc?: ReturnType<typeof fakeOidcLookup>) {
  const inviteLinkRepository = fakeInviteLinkRepository();
  const useCase = new CreateInviteLink({
    inviteLinkRepository,
    secureTokenGenerator: fixedTokenGenerator("link-token"),
    clock: fixedClock(),
    oidcConfigRepository: oidc,
  });
  return { inviteLinkRepository, useCase };
}

describe("CreateInviteLink", () => {
  it("stores only the token hash and returns the raw token once", async () => {
    const { inviteLinkRepository, useCase } = buildCreate();

    const result = await useCase.execute({ ...ADMIN, allowedEmailDomain: "Acme.test" });

    expect(result.token).toBe("link-token");
    expect(inviteLinkRepository.upserts[0]?.tokenHash).toEqual(hashOpaqueToken("link-token"));
    expect(JSON.stringify(inviteLinkRepository.upserts[0])).not.toContain("link-token");
  });

  it("expires after exactly 7 days", async () => {
    const { useCase } = buildCreate();

    const result = await useCase.execute({ ...ADMIN, allowedEmailDomain: "acme.test" });

    expect(INVITE_LINK_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(result.expiresAt).toBe(new Date(NOW.getTime() + INVITE_LINK_TTL_MS).toISOString());
  });

  it("stores the domain normalised and attributes the link to the acting admin", async () => {
    const { inviteLinkRepository, useCase } = buildCreate();

    await useCase.execute({ ...ADMIN, allowedEmailDomain: " Acme.TEST. " });

    expect(inviteLinkRepository.upserts[0]).toMatchObject({ tenantId: TENANT_ID, allowedEmailDomain: "acme.test", createdByUserId: "admin-1" });
  });

  it("refuses a member before touching the repository", async () => {
    const { inviteLinkRepository, useCase } = buildCreate();

    await expect(useCase.execute({ ...ADMIN, actingRole: "member", allowedEmailDomain: "acme.test" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(inviteLinkRepository.upsert).not.toHaveBeenCalled();
  });

  it.each([["gmail.com"], [""], ["not a domain"], ["a@b.com"]])("refuses the domain %j", async (domain) => {
    const { inviteLinkRepository, useCase } = buildCreate();

    await expect(useCase.execute({ ...ADMIN, allowedEmailDomain: domain })).rejects.toBeInstanceOf(ValidationError);
    expect(inviteLinkRepository.upsert).not.toHaveBeenCalled();
  });

  it("refuses a missing domain when SSO is not configured", async () => {
    const { useCase } = buildCreate(fakeOidcLookup());

    await expect(useCase.execute(ADMIN)).rejects.toBeInstanceOf(ValidationError);
  });

  it("stores no domain, and ignores the input, while SSO is configured", async () => {
    const { inviteLinkRepository, useCase } = buildCreate(fakeOidcLookup({ own: makeOidcConfig() }));

    const result = await useCase.execute({ ...ADMIN, allowedEmailDomain: "other.test" });

    expect(result.allowedEmailDomain).toBeNull();
    expect(inviteLinkRepository.upserts[0]?.allowedEmailDomain).toBeNull();
  });

  it("treats a disabled SSO config as not configured", async () => {
    const { inviteLinkRepository, useCase } = buildCreate(fakeOidcLookup({ own: makeOidcConfig({ status: "disabled" }) }));

    await useCase.execute({ ...ADMIN, allowedEmailDomain: "acme.test" });

    expect(inviteLinkRepository.upserts[0]?.allowedEmailDomain).toBe("acme.test");
  });

  it("refuses a domain another organisation holds an active SSO config for", async () => {
    const other = makeOidcConfig({ tenantId: "22222222-2222-2222-2222-222222222222" });
    const { inviteLinkRepository, useCase } = buildCreate(fakeOidcLookup({ byDomain: other }));

    await expect(useCase.execute({ ...ADMIN, allowedEmailDomain: "acme.test" })).rejects.toBeInstanceOf(ValidationError);
    expect(inviteLinkRepository.upsert).not.toHaveBeenCalled();
  });

  it("replaces: each create upserts the one row of the tenant", async () => {
    const { inviteLinkRepository, useCase } = buildCreate();

    await useCase.execute({ ...ADMIN, allowedEmailDomain: "acme.test" });
    await useCase.execute({ ...ADMIN, allowedEmailDomain: "acme.test" });

    expect(inviteLinkRepository.upserts.map((u) => u.tenantId)).toEqual([TENANT_ID, TENANT_ID]);
  });
});

describe("RevokeInviteLink", () => {
  it("deletes the tenant's link", async () => {
    const inviteLinkRepository = fakeInviteLinkRepository();

    await new RevokeInviteLink({ inviteLinkRepository }).execute({ actingRole: "admin", tenantId: TENANT_ID });

    expect(inviteLinkRepository.deletedTenants).toEqual([TENANT_ID]);
  });

  it("refuses a member", async () => {
    const inviteLinkRepository = fakeInviteLinkRepository();

    await expect(new RevokeInviteLink({ inviteLinkRepository }).execute({ actingRole: "member", tenantId: TENANT_ID })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(inviteLinkRepository.delete).not.toHaveBeenCalled();
  });
});

describe("GetInviteLinkStatus", () => {
  const LINK = {
    tenantId: TENANT_ID,
    allowedEmailDomain: "acme.test",
    createdByUserId: "admin-1",
    expiresAt: new Date(NOW.getTime() + 1000).toISOString(),
    createdAt: NOW.toISOString(),
  };

  it("reports no link", async () => {
    const useCase = new GetInviteLinkStatus({ inviteLinkRepository: fakeInviteLinkRepository(), clock: fixedClock() });

    expect(await useCase.execute({ actingRole: "admin", tenantId: TENANT_ID })).toEqual({ link: null, ssoConfigured: false });
  });

  it("reports domain and expiry, never a token", async () => {
    const useCase = new GetInviteLinkStatus({ inviteLinkRepository: fakeInviteLinkRepository({ current: LINK }), clock: fixedClock() });

    const status = await useCase.execute({ actingRole: "admin", tenantId: TENANT_ID });

    expect(status.link).toEqual({ allowedEmailDomain: "acme.test", expiresAt: LINK.expiresAt, expired: false });
  });

  it("flags an expired link", async () => {
    const useCase = new GetInviteLinkStatus({
      inviteLinkRepository: fakeInviteLinkRepository({ current: { ...LINK, expiresAt: NOW.toISOString() } }),
      clock: fixedClock(),
    });

    expect((await useCase.execute({ actingRole: "admin", tenantId: TENANT_ID })).link?.expired).toBe(true);
  });

  it("reports SSO configured", async () => {
    const useCase = new GetInviteLinkStatus({
      inviteLinkRepository: fakeInviteLinkRepository(),
      clock: fixedClock(),
      oidcConfigRepository: fakeOidcLookup({ own: makeOidcConfig() }),
    });

    expect((await useCase.execute({ actingRole: "admin", tenantId: TENANT_ID })).ssoConfigured).toBe(true);
  });

  it("refuses a member", async () => {
    const useCase = new GetInviteLinkStatus({ inviteLinkRepository: fakeInviteLinkRepository(), clock: fixedClock() });

    await expect(useCase.execute({ actingRole: "member", tenantId: TENANT_ID })).rejects.toBeInstanceOf(ForbiddenError);
  });
});
