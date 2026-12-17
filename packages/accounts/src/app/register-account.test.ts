// Unit test for RegisterAccount (rule-testing rule 4 — faked
// TenantProvisioner/UserRepository/PasswordHasher ports, never real
// Postgres). Pins the first-run claim semantics (plan-first-run.md Phase 1):
// registration is a one-time claim — refused once any user exists, adopts the
// sole tenant, refuses several/suspended tenants, and loses cleanly to a
// concurrent claimant. The real locks are covered by the integration tests.

import { describe, expect, it, vi } from "vitest";

import { EmailAlreadyInUseError, InstallClaimedError, InstallUnavailableError, ValidationError } from "../domain/errors.js";
import { RegisterAccount } from "./register-account.js";
import {
  NOW,
  TENANT_ID,
  fakePasswordHasher,
  fakeTenantProvisioner,
  fakeUserRepository,
  fakeWikiIngressIssuer,
  fakeWikiTenantConfigWriter,
  fixedClock,
} from "./test-support.js";

const TENANT = { id: TENANT_ID, key: "acme", name: "Acme", status: "active" } as const;

const INPUT = {
  companyKey: "acme",
  companyName: "Acme",
  adminEmail: "admin@acme.test",
  // 8+ characters — clears the MIN_PASSWORD_LENGTH validation floor.
  adminPassword: "hunter2!",
};

describe("RegisterAccount.execute", () => {
  it("registers the first admin when this call's provision created the tenant", async () => {
    const tenantProvisioner = fakeTenantProvisioner({ tenant: TENANT, created: true });
    const userRepository = fakeUserRepository({ insertResult: "echo" });
    const useCase = new RegisterAccount({
      tenantProvisioner,
      userRepository,
      passwordHasher: fakePasswordHasher(),
      
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).resolves.toEqual({ tenantId: TENANT_ID, userId: "user-1" });

    // Kills an ObjectLiteral mutant on the `provision()` call's argument
    // object — the input company key/name must actually flow through, not
    // an empty object.
    expect(tenantProvisioner.soleCalls).toEqual([{ key: "acme", name: "Acme" }]);
    // Kills an ObjectLiteral mutant on the `insert()` call's argument object,
    // and a StringLiteral mutant on the hardcoded "admin" role — the first
    // registered user for a company is always an admin, never any other
    // role/an empty string.
    expect(userRepository.insertCalls).toEqual([
      {
        tenantId: TENANT_ID,
        email: "admin@acme.test",
        passwordHash: "hashed:hunter2!",
        role: "admin",
      },
    ]);
  });

  it("adopts the sole existing tenant (user-less) instead of creating one from the submitted key", async () => {
    const adopted = { id: TENANT_ID, key: "old-key", name: "Old Name", status: "active" } as const;
    const tenantProvisioner = fakeTenantProvisioner({ tenant: TENANT, created: false }, adopted);
    const wikiIngressIssuer = fakeWikiIngressIssuer();
    const useCase = new RegisterAccount({
      tenantProvisioner,
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      wikiIngressIssuer,
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).resolves.toEqual({ tenantId: TENANT_ID, userId: "user-1" });
    // The wiki is provisioned under the ADOPTED tenant's key, not the submitted one.
    expect(wikiIngressIssuer.provisionCalls).toEqual([{ tenantId: TENANT_ID, ingressKey: "old-key" }]);
  });

  it("refuses with InstallClaimedError once any user exists, touching neither tenancy nor the insert", async () => {
    const tenantProvisioner = fakeTenantProvisioner({ tenant: TENANT, created: true });
    const userRepository = fakeUserRepository({ anyUserExists: true, insertResult: "echo" });
    const useCase = new RegisterAccount({
      tenantProvisioner,
      userRepository,
      passwordHasher: fakePasswordHasher(),
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(InstallClaimedError);
    expect(tenantProvisioner.soleCalls).toEqual([]);
    expect(userRepository.insertCalls).toEqual([]);
  });

  it("answers InstallClaimedError, not a second admin, when it loses the claim race at the insert", async () => {
    const wikiIngressIssuer = fakeWikiIngressIssuer();
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertFirstAdminResult: null }),
      passwordHasher: fakePasswordHasher(),
      wikiIngressIssuer,
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(InstallClaimedError);
    expect(wikiIngressIssuer.provisionCalls).toEqual([]);
  });

  it.each([
    ["several tenants (null)", null, "several_tenants"],
    ["a suspended sole tenant", { ...TENANT, status: "suspended" as const }, "tenant_not_active"],
    ["an offboarding sole tenant", { ...TENANT, status: "offboarding" as const }, "tenant_not_active"],
  ])("refuses with InstallUnavailableError for %s, logs it and writes no user", async (_name, sole, reason) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const userRepository = fakeUserRepository({ insertResult: "echo" });
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: false }, sole),
      userRepository,
      passwordHasher: fakePasswordHasher(),
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).rejects.toMatchObject({ name: "InstallUnavailableError", reason });
    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(InstallUnavailableError);
    expect(userRepository.insertCalls).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("rejects an empty companyKey with ValidationError before touching any port", async () => {
    const tenantProvisioner = fakeTenantProvisioner({ tenant: TENANT, created: true });
    const useCase = new RegisterAccount({
      tenantProvisioner,
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute({ ...INPUT, companyKey: "   " })).rejects.toMatchObject({
      field: "companyKey",
      message: "Invalid companyKey: must not be empty",
    });
    expect(tenantProvisioner.soleCalls).toEqual([]);
  });

  it("rejects an empty companyName with ValidationError", async () => {
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute({ ...INPUT, companyName: "" })).rejects.toMatchObject({
      field: "companyName",
      message: "Invalid companyName: must not be empty",
    });
    // Whitespace-only must ALSO be rejected — proves the check trims before
    // comparing, not just an exact-"" match.
    await expect(useCase.execute({ ...INPUT, companyName: "   " })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("rejects an adminEmail without an @ with ValidationError", async () => {
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute({ ...INPUT, adminEmail: "not-an-email" })).rejects.toMatchObject({
      field: "adminEmail",
      message: "Invalid adminEmail: must be an email address",
    });
    await expect(useCase.execute({ ...INPUT, adminEmail: "  " })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("rejects an adminPassword shorter than 8 characters with ValidationError", async () => {
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    // "hunter2" — 7 characters, one short of the minimum.
    await expect(useCase.execute({ ...INPUT, adminPassword: "hunter2" })).rejects.toMatchObject({
      field: "adminPassword",
    });
    // Whitespace-only clears the length bar but is still no password.
    await expect(useCase.execute({ ...INPUT, adminPassword: "        " })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("propagates EmailAlreadyInUseError from the adapter untouched", async () => {
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({
        insertResult: () => {
          throw new EmailAlreadyInUseError("admin@acme.test");
        },
      }),
      passwordHasher: fakePasswordHasher(),
      
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(EmailAlreadyInUseError);
  });

  it("provisions wiki ingress and onboards the wiki tenant config on successful registration", async () => {
    const wikiIngressIssuer = fakeWikiIngressIssuer();
    const wikiTenantConfigWriter = fakeWikiTenantConfigWriter();
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      
      wikiIngressIssuer,
      wikiTenantConfigWriter,
      clock: fixedClock(),
    });

    await useCase.execute(INPUT);

    expect(wikiIngressIssuer.provisionCalls).toEqual([{ tenantId: TENANT_ID, ingressKey: "acme" }]);
    expect(wikiTenantConfigWriter.upsertTenantConfigCalls).toEqual([{ tenantId: TENANT_ID, accessLevel: "internal", status: "active" }]);
  });

  it("never provisions wiki access when the claim is refused", async () => {
    const wikiIngressIssuer = fakeWikiIngressIssuer();
    const wikiTenantConfigWriter = fakeWikiTenantConfigWriter();
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: false }),
      userRepository: fakeUserRepository({ anyUserExists: true }),
      passwordHasher: fakePasswordHasher(),
      wikiIngressIssuer,
      wikiTenantConfigWriter,
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(InstallClaimedError);

    expect(wikiIngressIssuer.provisionCalls).toEqual([]);
    expect(wikiTenantConfigWriter.upsertTenantConfigCalls).toEqual([]);
  });

  it("keeps an adopted tenant's existing wiki config: neither overwrites it nor repeats the ingress", async () => {
    const wikiIngressIssuer = fakeWikiIngressIssuer();
    const wikiTenantConfigWriter = fakeWikiTenantConfigWriter({
      existingConfig: { tenantId: TENANT_ID, accessLevel: "restricted", status: "active", createdAt: "x", updatedAt: "x" },
    });
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: false }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      wikiIngressIssuer,
      wikiTenantConfigWriter,
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).resolves.toEqual({ tenantId: TENANT_ID, userId: "user-1" });

    expect(wikiTenantConfigWriter.upsertTenantConfigCalls).toEqual([]);
    expect(wikiIngressIssuer.provisionCalls).toEqual([]);
  });

  it("still registers and provisions the wiki when reading the existing wiki config fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const wikiTenantConfigWriter = fakeWikiTenantConfigWriter({ getTenantConfigRejects: true });
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter,
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).resolves.toEqual({ tenantId: TENANT_ID, userId: "user-1" });
    expect(wikiTenantConfigWriter.upsertTenantConfigCalls).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it("still completes registration and still onboards the wiki tenant config when wikiIngressIssuer.provision rejects", async () => {
    const wikiIngressIssuer = fakeWikiIngressIssuer({ provisionRejects: true });
    const wikiTenantConfigWriter = fakeWikiTenantConfigWriter();
    const failures: Array<{ tenantId: string; step: string; cause: unknown }> = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      
      wikiIngressIssuer,
      wikiTenantConfigWriter,
      onWikiProvisioningFailure: (tenantId, step, cause) => failures.push({ tenantId, step, cause }),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).resolves.toEqual({ tenantId: TENANT_ID, userId: "user-1" });

    expect(wikiTenantConfigWriter.upsertTenantConfigCalls).toEqual([{ tenantId: TENANT_ID, accessLevel: "internal", status: "active" }]);
    expect(failures).toEqual([{ tenantId: TENANT_ID, step: "ingress", cause: expect.any(Error) }]);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    errorSpy.mockRestore();
  });

  it("still completes registration and still provisions wiki ingress when wikiTenantConfigWriter.upsertTenantConfig rejects", async () => {
    const wikiIngressIssuer = fakeWikiIngressIssuer();
    const wikiTenantConfigWriter = fakeWikiTenantConfigWriter({ upsertTenantConfigRejects: true });
    const failures: Array<{ tenantId: string; step: string; cause: unknown }> = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      
      wikiIngressIssuer,
      wikiTenantConfigWriter,
      onWikiProvisioningFailure: (tenantId, step, cause) => failures.push({ tenantId, step, cause }),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).resolves.toEqual({ tenantId: TENANT_ID, userId: "user-1" });

    expect(wikiIngressIssuer.provisionCalls).toEqual([{ tenantId: TENANT_ID, ingressKey: "acme" }]);
    expect(failures).toEqual([{ tenantId: TENANT_ID, step: "tenant-config", cause: expect.any(Error) }]);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    errorSpy.mockRestore();
  });
});
