// Unit test for ResolveLoginMethod (rule-testing rule 4). R7's four branches
// — domain match / no config / disabled config / no domain match — each
// asserted independently.

import { describe, expect, it, vi } from "vitest";

import { OidcDiscoveryError } from "../domain/errors.js";
import type { OidcConfig } from "../domain/oidc-config.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import { ResolveLoginMethod } from "./resolve-login-method.js";
import type { StartOidcLogin } from "./start-oidc-login.js";

const NOW = "2026-08-10T00:00:00.000Z";

const ACTIVE_CONFIG: OidcConfig = {
  id: "oidc-1",
  tenantId: "tenant-1",
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  allowedEmailDomain: "acme.com",
  ssoEnforced: false,
  status: "active",
  hasBeenUsedSuccessfully: false,
  createdAt: NOW,
  updatedAt: NOW,
};

function fakeOidcConfigRepository(config: OidcConfig | null): Pick<OidcConfigRepository, "findByAllowedDomain"> & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    findByAllowedDomain: vi.fn(async (domain: string) => {
      calls.push(domain);
      return config;
    }),
  };
}

const BINDING = { stateHash: "ab".repeat(32), secret: "binding-secret" };

function fakeStartOidcLogin(startUrl = "https://idp.example.com/authorize?..."): Pick<StartOidcLogin, "execute"> & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    execute: vi.fn(async (input) => {
      calls.push(input);
      return { startUrl, browserBinding: BINDING };
    }),
  };
}

describe("ResolveLoginMethod.execute", () => {
  it("R7: domain match on an active config returns {method:'sso', startUrl}, composing StartOidcLogin with the resolved config", async () => {
    const oidcConfigRepository = fakeOidcConfigRepository(ACTIVE_CONFIG);
    const startOidcLogin = fakeStartOidcLogin("https://idp.example.com/authorize?state=abc");
    const useCase = new ResolveLoginMethod({ oidcConfigRepository, startOidcLogin });

    const result = await useCase.execute({ email: "new.hire@ACME.com" });

    expect(result).toEqual({ method: "sso", passwordAllowed: true, startUrl: "https://idp.example.com/authorize?state=abc", browserBinding: BINDING });
    expect(oidcConfigRepository.calls).toEqual(["acme.com"]); // lowercased before lookup
    expect(startOidcLogin.calls).toEqual([{ tenantId: "tenant-1", issuer: "https://idp.example.com", clientId: "client-abc" }]);
  });

  it("R7: no config for the domain returns {method:'password'}", async () => {
    const oidcConfigRepository = fakeOidcConfigRepository(null);
    const startOidcLogin = fakeStartOidcLogin();
    const useCase = new ResolveLoginMethod({ oidcConfigRepository, startOidcLogin });

    await expect(useCase.execute({ email: "someone@other.com" })).resolves.toEqual({ method: "password" });
    expect(startOidcLogin.calls).toEqual([]);
  });

  it("R7: a disabled config for the domain returns {method:'password'}, never routing to SSO", async () => {
    const oidcConfigRepository = fakeOidcConfigRepository({ ...ACTIVE_CONFIG, status: "disabled" });
    const startOidcLogin = fakeStartOidcLogin();
    const useCase = new ResolveLoginMethod({ oidcConfigRepository, startOidcLogin });

    await expect(useCase.execute({ email: "user@acme.com" })).resolves.toEqual({ method: "password" });
    expect(startOidcLogin.calls).toEqual([]);
  });

  it("R7: an email with no (or more than one) '@' returns {method:'password'} without consulting the repository", async () => {
    const oidcConfigRepository = fakeOidcConfigRepository(ACTIVE_CONFIG);
    const startOidcLogin = fakeStartOidcLogin();
    const useCase = new ResolveLoginMethod({ oidcConfigRepository, startOidcLogin });

    await expect(useCase.execute({ email: "not-an-email" })).resolves.toEqual({ method: "password" });
    expect(oidcConfigRepository.calls).toEqual([]);
  });
});

describe("ResolveLoginMethod.execute — public mail domains", () => {
  it("ignores a saved config for a public mail domain", async () => {
    const oidcConfigRepository = fakeOidcConfigRepository({ ...ACTIVE_CONFIG, allowedEmailDomain: "gmail.com" });
    const startOidcLogin = fakeStartOidcLogin();
    const useCase = new ResolveLoginMethod({ oidcConfigRepository, startOidcLogin });

    await expect(useCase.execute({ email: "someone@gmail.com" })).resolves.toEqual({ method: "password" });
    expect(startOidcLogin.calls).toEqual([]);
  });
});

describe("ResolveLoginMethod.execute — IdP discovery fails (P10)", () => {
  function failingStart(error: Error): Pick<StartOidcLogin, "execute"> {
    return { execute: vi.fn().mockRejectedValue(error) };
  }
  const discoveryError = new OidcDiscoveryError("https://idp.example.com", "unreachable");

  it("offers the password form when SSO is not enforced", async () => {
    const useCase = new ResolveLoginMethod({ oidcConfigRepository: fakeOidcConfigRepository(ACTIVE_CONFIG), startOidcLogin: failingStart(discoveryError) });

    await expect(useCase.execute({ email: "user@acme.com" })).resolves.toEqual({ method: "password", idpUnavailable: true });
  });

  it("surfaces the typed error when SSO is enforced", async () => {
    const oidcConfigRepository = fakeOidcConfigRepository({ ...ACTIVE_CONFIG, ssoEnforced: true });
    const useCase = new ResolveLoginMethod({ oidcConfigRepository, startOidcLogin: failingStart(discoveryError) });

    await expect(useCase.execute({ email: "user@acme.com" })).rejects.toBe(discoveryError);
  });

  it("does not turn an unrelated failure into the password form", async () => {
    const useCase = new ResolveLoginMethod({ oidcConfigRepository: fakeOidcConfigRepository(ACTIVE_CONFIG), startOidcLogin: failingStart(new Error("db down")) });

    await expect(useCase.execute({ email: "user@acme.com" })).rejects.toThrow("db down");
  });
});
