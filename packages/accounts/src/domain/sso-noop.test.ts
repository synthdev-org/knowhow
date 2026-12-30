import { describe, expect, it } from "vitest";

import { NOOP_SSO } from "./sso-noop.js";

const { login, admin } = NOOP_SSO;

describe("NOOP_SSO fail-closed truth table", () => {
  it("login method is password only", async () => {
    expect(await login.resolveLoginMethod({ email: "a@acme.com", redirectUri: "https://x/cb" })).toEqual({ method: "password" });
  });
  it("completeLogin is idp_unavailable", async () => {
    expect(await login.completeLogin({ state: "s", authorizationCode: "c", redirectUri: "r", browserBinding: null })).toEqual({ ok: false, reason: "idp_unavailable" });
  });
  it("linkIdentity is unavailable", async () => {
    expect(await login.linkIdentity({ tenantId: "t", userId: "u", issuer: "i", subject: "s" })).toEqual({ ok: false, reason: "unavailable" });
  });
  it("abandonLogin is ok", async () => {
    expect(await login.abandonLogin({ state: "s", browserBinding: null })).toEqual({ ok: true });
  });
  it("enforced, configured and claimed are all false", async () => {
    expect([await login.isSsoEnforced("t"), await login.isSsoConfigured("t"), await login.isDomainClaimedByOtherTenant({ tenantId: "t", domain: "acme.com" })]).toEqual([false, false, false]);
  });
  it("admin writes are unavailable, read is an empty config", async () => {
    const input = { tenantId: "t", issuer: "i", clientId: "c", clientSecret: "s", allowedEmailDomain: "acme.com" };
    expect(await admin.configure({ ...input, groupsClaim: "groups" })).toEqual({ ok: false, reason: "unavailable" });
    expect(await admin.configure(input)).toEqual({ ok: false, reason: "unavailable" });
    expect(await admin.update({ ...input, groupsClaim: "groups" })).toEqual({ ok: false, reason: "unavailable" });
    expect(await admin.update(input)).toEqual({ ok: false, reason: "unavailable" });
    expect(await admin.getConfig("t")).toEqual({ ok: true, config: null });
    expect(await admin.disable("t")).toEqual({ ok: false, reason: "unavailable" });
  });
  it("never throws on garbage input", async () => {
    await expect(login.resolveLoginMethod(undefined as never)).resolves.toEqual({ method: "password" });
    await expect(admin.configure(undefined as never)).resolves.toMatchObject({ ok: false });
  });
});
