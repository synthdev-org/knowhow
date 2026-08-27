// Unit test for RegisterAccount (rule-testing rule 4 — faked
// TenantProvisioner/UserRepository/PasswordHasher ports, never real
// Postgres). Pins the security-amended registration semantics: registration
// only proceeds when THIS call's provision created the tenant
// (`created: true`); any pre-existing tenant — crucially INCLUDING one with
// zero active users (the dormant-tenant-takeover finding) — is rejected with
// AlreadyRegisteredError, plus the adapter's EmailAlreadyInUseError
// propagating untouched.

import { describe, expect, it, vi } from "vitest";

import { AlreadyRegisteredError, EmailAlreadyInUseError, ValidationError } from "../domain/errors.js";
import { RegisterAccount } from "./register-account.js";
import {
  NOW,
  TENANT_ID,
  fakePasswordHasher,
  fakeTenantEntitlementWriter,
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
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).resolves.toEqual({ tenantId: TENANT_ID, userId: "user-1" });

    // Kills an ObjectLiteral mutant on the `provision()` call's argument
    // object — the input company key/name must actually flow through, not
    // an empty object.
    expect(tenantProvisioner.calls).toEqual([{ key: "acme", name: "Acme" }]);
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

  it("rejects a pre-existing tenant even with ZERO active users — no dormant-tenant takeover", async () => {
    // The tenant exists (created: false) but has no users at all — the exact
    // state of an ops-provisioned tenant, a tenant from before accounts/
    // existed, or a crashed partial registration. Claiming it must fail:
    // `created`, not "does it have users yet?", is the enforcement.
    const userRepository = fakeUserRepository({ activeUsers: [], insertResult: "echo" });
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: false }),
      userRepository,
      passwordHasher: fakePasswordHasher(),
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(AlreadyRegisteredError);
    // The stranger's admin row must never have been written.
    expect(userRepository.insertCalls).toEqual([]);
  });

  it("rejects a pre-existing tenant that already has an active user", async () => {
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: false }),
      userRepository: fakeUserRepository({
        activeUsers: [
          {
            id: "existing-user",
            tenantId: TENANT_ID,
            email: "existing@acme.test",
            passwordHash: "x",
            role: "admin",
            status: "active",
            createdAt: "2026-07-27T00:00:00.000Z",
            updatedAt: "2026-07-27T00:00:00.000Z",
          },
        ],
        insertResult: "echo",
      }),
      passwordHasher: fakePasswordHasher(),
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(AlreadyRegisteredError);
  });

  it("rejects an already-registered adminEmail BEFORE provisioning any tenant — the companyKey is never burned", async () => {
    const tenantProvisioner = fakeTenantProvisioner({ tenant: TENANT, created: true });
    const useCase = new RegisterAccount({
      tenantProvisioner,
      userRepository: fakeUserRepository({ emailInUse: true, insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(EmailAlreadyInUseError);
    // The whole point of the pre-check: no tenant row was created for a
    // registration that was always going to fail on the email.
    expect(tenantProvisioner.calls).toEqual([]);
  });

  it("rejects an empty companyKey with ValidationError before touching any port", async () => {
    const tenantProvisioner = fakeTenantProvisioner({ tenant: TENANT, created: true });
    const useCase = new RegisterAccount({
      tenantProvisioner,
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute({ ...INPUT, companyKey: "   " })).rejects.toMatchObject({
      field: "companyKey",
      message: "Invalid companyKey: must not be empty",
    });
    expect(tenantProvisioner.calls).toEqual([]);
  });

  it("rejects an empty companyName with ValidationError", async () => {
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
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
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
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
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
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
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(EmailAlreadyInUseError);
  });

  // spec-licensing.md Decision 5 — step 4 (see register-account.ts's own
  // header comment): a successful registration always grants a 14-day
  // trial, and a failure of that grant must never fail the registration
  // itself (plan-deliver-licensing.md §8.5's named crash-window unit test).
  it("grants a 14-day trial for the newly created tenant, expiring exactly 14 days after the clock's now()", async () => {
    const tenantEntitlementWriter = fakeTenantEntitlementWriter();
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      tenantEntitlementWriter,
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(NOW),
    });

    await useCase.execute(INPUT);

    const expectedExpiresAt = new Date(NOW.getTime() + 14 * 24 * 60 * 60 * 1000);
    expect(tenantEntitlementWriter.grantTrialCalls).toEqual([{ tenantId: TENANT_ID, expiresAt: expectedExpiresAt }]);
  });

  // WHY THERE IS NO "execute the same registration twice and assert one
  // trial" test HERE (docs/plans/plan-deliver-licensing.md task #12): a
  // retried registration can never reach the grantTrial step a second time.
  // `execute` rejects with AlreadyRegisteredError the moment
  // `provision()` reports `created: false` (see the "rejects ... when the
  // tenant already existed" tests above and register-account.ts's own header
  // comment) — the throw happens BEFORE step 4, so a literal double-execute
  // would only ever prove that the guard fired, not that grantTrial is
  // idempotent. The real idempotency guarantee (`ON CONFLICT (tenant_id) DO
  // NOTHING` being a TRUE no-op on a retry, never a second/later/shorter
  // trial window) is therefore proven where it actually lives — against real
  // Postgres, in
  // packages/licensing/src/app/tenant-entitlement-writer-impl.integration.test.ts.
  //
  // What DOES have to hold here for that licensing-level guarantee to apply
  // to a real retried registration is the property below: the (tenantId,
  // expiresAt) pair this use case passes must be a pure function of the
  // registration's own inputs (the provisioned tenant + the injected clock),
  // never a freshly-randomized value per attempt — otherwise a retry that
  // did reach licensing/ would be asking for a *different* window and the
  // no-op would be hiding a discrepancy rather than absorbing a duplicate.
  it("never reaches the grantTrial step when the tenant already existed — a retried registration is rejected before step 4", async () => {
    // Pins the claim the comment above depends on: on a retry, `created:
    // false` short-circuits `execute` before the licensing call, which is
    // why the ON CONFLICT DO NOTHING idempotency proof belongs in
    // licensing/'s own integration suite rather than here.
    const tenantEntitlementWriter = fakeTenantEntitlementWriter();
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: false }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      tenantEntitlementWriter,
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(NOW),
    });

    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(AlreadyRegisteredError);

    expect(tenantEntitlementWriter.grantTrialCalls).toEqual([]);
  });

  it("passes a deterministic (tenantId, expiresAt) pair derived only from the provisioned tenant and the clock — identical across repeated executions, never re-randomized", async () => {
    const tenantEntitlementWriter = fakeTenantEntitlementWriter();
    const buildUseCase = () =>
      new RegisterAccount({
        tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
        userRepository: fakeUserRepository({ insertResult: "echo" }),
        passwordHasher: fakePasswordHasher(),
        tenantEntitlementWriter,
        wikiIngressIssuer: fakeWikiIngressIssuer(),
        wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
        clock: fixedClock(NOW),
      });

    // Two independent executions of the SAME registration inputs against the
    // same shared writer — only possible in this fake world (see the comment
    // above: production's `created` guard forbids it), which is exactly what
    // makes it a clean probe of the argument-determinism property alone.
    await buildUseCase().execute(INPUT);
    await buildUseCase().execute(INPUT);

    const expectedExpiresAt = new Date(NOW.getTime() + 14 * 24 * 60 * 60 * 1000);
    expect(tenantEntitlementWriter.grantTrialCalls).toEqual([
      { tenantId: TENANT_ID, expiresAt: expectedExpiresAt },
      { tenantId: TENANT_ID, expiresAt: expectedExpiresAt },
    ]);
  });

  it("still completes registration successfully when grantTrial rejects — the failure is observable (logged), never fatal to signup", async () => {
    const tenantEntitlementWriter = fakeTenantEntitlementWriter({ grantTrialRejects: true });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      tenantEntitlementWriter,
      wikiIngressIssuer: fakeWikiIngressIssuer(),
      wikiTenantConfigWriter: fakeWikiTenantConfigWriter(),
      clock: fixedClock(NOW),
    });

    await expect(useCase.execute(INPUT)).resolves.toEqual({ tenantId: TENANT_ID, userId: "user-1" });

    // The failed attempt still happened (proves it wasn't silently skipped)
    // and was logged, not swallowed without a trace — with the actual
    // tenant/cause context attached, not an empty placeholder.
    expect(tenantEntitlementWriter.grantTrialCalls).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toBe(
      "accounts: RegisterAccount failed to grantTrial — tenant/user already committed, trial grant will lag until reconciliation",
    );
    expect(errorSpy.mock.calls[0]?.[1]).toMatchObject({ tenantId: TENANT_ID });

    errorSpy.mockRestore();
  });

  it("provisions wiki ingress and onboards the wiki tenant config on successful registration", async () => {
    const wikiIngressIssuer = fakeWikiIngressIssuer();
    const wikiTenantConfigWriter = fakeWikiTenantConfigWriter();
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: true }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
      wikiIngressIssuer,
      wikiTenantConfigWriter,
      clock: fixedClock(),
    });

    await useCase.execute(INPUT);

    expect(wikiIngressIssuer.provisionCalls).toEqual([{ tenantId: TENANT_ID, ingressKey: "acme" }]);
    expect(wikiTenantConfigWriter.upsertTenantConfigCalls).toEqual([{ tenantId: TENANT_ID, accessLevel: "internal", status: "active" }]);
  });

  it("never provisions wiki access when registration is rejected before the tenant is created", async () => {
    const wikiIngressIssuer = fakeWikiIngressIssuer();
    const wikiTenantConfigWriter = fakeWikiTenantConfigWriter();
    const useCase = new RegisterAccount({
      tenantProvisioner: fakeTenantProvisioner({ tenant: TENANT, created: false }),
      userRepository: fakeUserRepository({ insertResult: "echo" }),
      passwordHasher: fakePasswordHasher(),
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
      wikiIngressIssuer,
      wikiTenantConfigWriter,
      clock: fixedClock(),
    });

    await expect(useCase.execute(INPUT)).rejects.toBeInstanceOf(AlreadyRegisteredError);

    expect(wikiIngressIssuer.provisionCalls).toEqual([]);
    expect(wikiTenantConfigWriter.upsertTenantConfigCalls).toEqual([]);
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
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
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
      tenantEntitlementWriter: fakeTenantEntitlementWriter(),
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
