// CASL is checked before the port, and the tenant only ever comes from the session.
import type { SsoAdminPort, SsoOidcConfig } from "@knowhow/tier1-ports";
import { describe, expect, it, vi } from "vitest";

import { ForbiddenError, ValidationError } from "../domain/errors.js";
import { ConfigureSso, DisableSso, GetSsoConfig, UpdateSsoConfig } from "./sso-config.js";

const CONFIG: SsoOidcConfig = {
  id: "c1", tenantId: "t1", issuer: "https://idp", clientId: "cid", allowedEmailDomain: "acme.test",
  ssoEnforced: false, status: "active", hasBeenUsedSuccessfully: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};
const FIELDS = { issuer: "https://idp", clientId: "cid", clientSecret: "shh", allowedEmailDomain: "acme.test" };

function admin() {
  return {
    configure: vi.fn(async () => ({ ok: true as const, config: CONFIG })),
    update: vi.fn(async () => ({ ok: true as const, config: CONFIG })),
    getConfig: vi.fn(async () => ({ ok: true as const, config: CONFIG })),
    disable: vi.fn(async () => ({ ok: true as const })),
  } satisfies SsoAdminPort;
}

describe("SSO management use cases", () => {
  it.each([
    ["configure", (a: SsoAdminPort) => new ConfigureSso({ admin: a }).execute({ actingRole: "member", tenantId: "t1", ...FIELDS }), "configure"],
    ["update", (a: SsoAdminPort) => new UpdateSsoConfig({ admin: a }).execute({ actingRole: "member", tenantId: "t1", ...FIELDS }), "update"],
    ["disable", (a: SsoAdminPort) => new DisableSso({ admin: a }).execute({ actingRole: "member", tenantId: "t1" }), "disable"],
  ] as const)("refuses a member to %s without calling the port", async (_n, run, method) => {
    const port = admin();

    await expect(run(port)).rejects.toBeInstanceOf(ForbiddenError);
    expect(port[method]).not.toHaveBeenCalled();
  });

  it("lets a member read the config", async () => {
    const port = admin();

    await expect(new GetSsoConfig({ admin: port }).execute({ actingRole: "member", tenantId: "t1" })).resolves.toEqual({ ok: true, config: CONFIG });
    expect(port.getConfig).toHaveBeenCalledWith("t1");
  });

  it("passes the session tenant and only the declared fields to configure and update, never the role", async () => {
    const port = admin();

    await new ConfigureSso({ admin: port }).execute({ actingRole: "admin", tenantId: "t1", ...FIELDS });
    await new UpdateSsoConfig({ admin: port }).execute({ actingRole: "admin", tenantId: "t1", ...FIELDS, ssoEnforced: true });

    expect(port.configure).toHaveBeenCalledWith({ tenantId: "t1", ...FIELDS });
    expect(port.update).toHaveBeenCalledWith({ tenantId: "t1", ...FIELDS, ssoEnforced: true });
  });

  it("passes groupsClaim to the port when set and omits the key when not", async () => {
    const port = admin();

    await new ConfigureSso({ admin: port }).execute({ actingRole: "admin", tenantId: "t1", ...FIELDS, groupsClaim: "groups" });
    await new UpdateSsoConfig({ admin: port }).execute({ actingRole: "admin", tenantId: "t1", ...FIELDS, groupsClaim: "groups" });
    await new UpdateSsoConfig({ admin: port }).execute({ actingRole: "admin", tenantId: "t1", ...FIELDS });

    expect(port.configure).toHaveBeenCalledWith({ tenantId: "t1", ...FIELDS, groupsClaim: "groups" });
    expect(port.update).toHaveBeenNthCalledWith(1, { tenantId: "t1", ...FIELDS, groupsClaim: "groups", ssoEnforced: undefined });
    expect(port.update).toHaveBeenNthCalledWith(2, { tenantId: "t1", ...FIELDS, ssoEnforced: undefined });
  });

  it.each(["", "has space", "x".repeat(65), "a@b"])("rejects groupsClaim %j before any port call", async (groupsClaim) => {
    const port = admin();

    await expect(new ConfigureSso({ admin: port }).execute({ actingRole: "admin", tenantId: "t1", ...FIELDS, groupsClaim })).rejects.toThrow(ValidationError);
    await expect(new UpdateSsoConfig({ admin: port }).execute({ actingRole: "admin", tenantId: "t1", ...FIELDS, groupsClaim })).rejects.toThrow(ValidationError);
    expect(port.configure).not.toHaveBeenCalled();
    expect(port.update).not.toHaveBeenCalled();
  });

  it("returns the port's typed failure unchanged", async () => {
    const port = { ...admin(), configure: vi.fn(async () => ({ ok: false as const, reason: "domain_taken" as const })) };

    await expect(new ConfigureSso({ admin: port }).execute({ actingRole: "admin", tenantId: "t1", ...FIELDS })).resolves.toEqual({ ok: false, reason: "domain_taken" });
  });

  it("disables through the port for an admin", async () => {
    const port = admin();

    await expect(new DisableSso({ admin: port }).execute({ actingRole: "admin", tenantId: "t1" })).resolves.toEqual({ ok: true });
    expect(port.disable).toHaveBeenCalledWith("t1");
  });

  it.each(["gmail.com", "Outlook.com.", "not a domain", "a@b.com"])("refuses %s as the allowed domain without calling the port", async (allowedEmailDomain) => {
    const port = admin();
    const input = { actingRole: "admin", tenantId: "t1", ...FIELDS, allowedEmailDomain } as const;

    await expect(new ConfigureSso({ admin: port }).execute(input)).resolves.toEqual({ ok: false, reason: "invalid_domain" });
    await expect(new UpdateSsoConfig({ admin: port }).execute(input)).resolves.toEqual({ ok: false, reason: "invalid_domain" });
    expect(port.configure).not.toHaveBeenCalled();
    expect(port.update).not.toHaveBeenCalled();
  });

  it("hands the plugin the normalised domain", async () => {
    const port = admin();

    await new ConfigureSso({ admin: port }).execute({ actingRole: "admin", tenantId: "t1", ...FIELDS, allowedEmailDomain: " ACME.test. " });
    expect(port.configure).toHaveBeenCalledWith(expect.objectContaining({ allowedEmailDomain: "acme.test" }));
  });
});
