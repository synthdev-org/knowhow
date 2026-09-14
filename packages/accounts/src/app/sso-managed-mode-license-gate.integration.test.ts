// Integration coverage for plan-knowhow-phase-3.md Phase 4's own Tests
// subsection: "managed-mode per-tenant gate exercised against all seven [now
// eight] use cases against a real test Postgres and a faked
// LicenseStatusProvider (a real dependency for the use cases' own DB calls
// is what makes this Integration rather than Unit, even though the license
// backend itself is faked here)." Every one of `sso-provider-license-gate.ts`'s
// eight call sites (configure/update/disable/getConfig/completeLogin/
// linkProvisionedUser/isSsoEnforced/resolveLoginMethod) already has thorough
// UNIT coverage (rule-testing rule 4, ports faked at the boundary) in each
// use case's own *.test.ts file and in login.test.ts/resolve-login-method.
// test.ts's own "PL5 managed-mode per-tenant license gate" describe blocks —
// this file does NOT re-test that branch logic (rule-testing rule 7: "do not
// re-test business logic here, that's already covered by unit tests"). What
// it proves that those unit tests structurally cannot: `Login`'s real
// `PgUserRepository.findByEmail` lookup and `CompleteOidcLogin`'s real
// `UserRepository.insert`/`findById` calls are wired correctly ALONGSIDE the
// gate, end to end, against a real database — i.e. that the gate wiring this
// plan-audit fix added actually survives contact with the real DB-backed
// collaborators every other gated call site's own unit tests fake away.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { LicenseStatus, LicenseStatusProvider } from "@knowhow/licensing";
import type { SsoProvider } from "@knowhow/tier1-ports";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { HashWasmPasswordHasher } from "../adapters/crypto/hash-wasm-password-hasher.js";
import { CryptoSecureTokenGenerator } from "../adapters/crypto/crypto-secure-token-generator.js";
import { SYSTEM_CLOCK } from "../adapters/crypto/system-clock.js";
import { PgSessionStore } from "../adapters/postgres/pg-session-store.js";
import { PgUserRepository } from "../adapters/postgres/pg-user-repository.js";
import { ConfigureOidc, SsoProviderUnavailableError as ConfigureUnavailableError } from "./configure-oidc.js";
import { CompleteOidcLogin } from "./complete-oidc-login.js";
import { DisableOidc, SsoProviderUnavailableError as DisableUnavailableError } from "./disable-oidc.js";
import { GetOidcConfig } from "./get-oidc-config.js";
import { Login } from "./login.js";
import { ResolveLoginMethod } from "./resolve-login-method.js";
import { UpdateOidcConfig, SsoProviderUnavailableError as UpdateUnavailableError } from "./update-oidc-config.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(CURRENT_DIR, "../adapters/postgres/migrations");
const TENANCY_MIGRATION_PATH = path.join(CURRENT_DIR, "../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql");

const SESSION_TTL_MS = 3_600_000;
const ADMIN_PASSWORD = "sso-gate-integration-test-password-1";

const DISABLED_STATUS: LicenseStatus = { state: "disabled", reason: "expired", notValidSince: new Date("2020-01-01") };
const VALID_STATUS: LicenseStatus = { state: "valid" };

function fakeLicenseStatusProvider(status: LicenseStatus): Pick<LicenseStatusProvider, "getStatus"> {
  return { getStatus: async () => status };
}

/** A full `SsoProvider` fake — every method recorded, every method
 *  answering a benign success shape unless a test overrides it. Recording
 *  every call (not just the ones a given test cares about) is what proves
 *  a denied gate call NEVER reaches the real provider, the property this
 *  whole file exists to check against real DB-backed collaborators. */
function fakeSsoProvider(tenantId: string, overrides: Partial<SsoProvider> = {}): SsoProvider & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    resolveLoginMethod: async (input) => {
      calls.push("resolveLoginMethod");
      return { method: "sso", startUrl: "https://idp.example.com/authorize", tenantId };
    },
    isSsoEnforced: async () => {
      calls.push("isSsoEnforced");
      return true;
    },
    completeLogin: async () => {
      calls.push("completeLogin");
      return { ok: true, resolution: "existing_identity", tenantId, userId: "unused-by-default" };
    },
    linkProvisionedUser: async () => {
      calls.push("linkProvisionedUser");
      return { ok: true };
    },
    configure: async () => {
      calls.push("configure");
      return {
        ok: true,
        config: {
          id: randomUUID(),
          tenantId,
          issuer: "https://idp.example.com",
          clientId: "client",
          allowedEmailDomain: "acme.test",
          ssoEnforced: false,
          status: "active",
          hasBeenUsedSuccessfully: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      };
    },
    update: async () => {
      calls.push("update");
      return {
        ok: true,
        config: {
          id: randomUUID(),
          tenantId,
          issuer: "https://idp.example.com",
          clientId: "client",
          allowedEmailDomain: "acme.test",
          ssoEnforced: false,
          status: "active",
          hasBeenUsedSuccessfully: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      };
    },
    getConfig: async () => {
      calls.push("getConfig");
      return { ok: true, config: null };
    },
    disable: async () => {
      calls.push("disable");
      return { ok: true };
    },
    ...overrides,
  };
}

describe("SsoProvider managed-mode per-tenant license gate — real Postgres (plan-knowhow-phase-3.md Phase 4 Tests)", () => {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });
  const pool = new Pool({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });

  const tenantId = randomUUID();
  const passwordHasher = new HashWasmPasswordHasher();
  const secureTokenGenerator = new CryptoSecureTokenGenerator();
  const clock = SYSTEM_CLOCK;
  const userRepository = new PgUserRepository(pool, pool);
  const sessionStore = new PgSessionStore(pool, pool);

  let adminUserId: string;
  let adminEmail: string;

  beforeAll(async () => {
    await client.connect();

    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE;");

    const { rows: tenancyTenantRows } = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyTenantRows[0]?.exists) {
      await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }
    await client.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'SSO Gate Integration Test Tenant');", [
      tenantId,
      `sso-gate-integration-test-${tenantId}`,
    ]);

    // accounts/'s own real migrations, applied verbatim in filename order —
    // same discovery/apply pattern accounts-management.integration.test.ts
    // already establishes, not a hand-copied schema description.
    for (const filename of readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      await client.query(readFileSync(path.join(MIGRATIONS_DIR, filename), "utf-8"));
    }

    adminEmail = `admin-${tenantId}@acme.test`;
    const passwordHash = await passwordHasher.hash(ADMIN_PASSWORD);
    const created = await userRepository.insert({
      tenantId,
      email: adminEmail,
      passwordHash,
      role: "admin",
    });
    adminUserId = created.id;
  }, 60_000);

  afterAll(async () => {
    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
    await client.end();
    await pool.end();
  });

  describe("ConfigureOidc", () => {
    const input = { actingRole: "admin" as const, tenantId, issuer: "https://idp.example.com", clientId: "c", clientSecret: "s", allowedEmailDomain: "acme.test" };

    it("a disabled license denies the gate before the real ssoProvider is ever called", async () => {
      const ssoProvider = fakeSsoProvider(tenantId);
      const useCase = new ConfigureOidc({ ssoProvider, licenseStatusProvider: fakeLicenseStatusProvider(DISABLED_STATUS) });
      await expect(useCase.execute(input)).rejects.toBeInstanceOf(ConfigureUnavailableError);
      expect(ssoProvider.calls).toEqual([]);
    });

    it("a valid license lets the call through to the real ssoProvider", async () => {
      const ssoProvider = fakeSsoProvider(tenantId);
      const useCase = new ConfigureOidc({ ssoProvider, licenseStatusProvider: fakeLicenseStatusProvider(VALID_STATUS) });
      await expect(useCase.execute(input)).resolves.toMatchObject({ tenantId });
      expect(ssoProvider.calls).toEqual(["configure"]);
    });
  });

  describe("UpdateOidcConfig", () => {
    const input = { actingRole: "admin" as const, tenantId, issuer: "https://idp.example.com", clientId: "c", clientSecret: "s", allowedEmailDomain: "acme.test" };

    it("a disabled license denies the gate before the real ssoProvider is ever called", async () => {
      const ssoProvider = fakeSsoProvider(tenantId);
      const useCase = new UpdateOidcConfig({ ssoProvider, licenseStatusProvider: fakeLicenseStatusProvider(DISABLED_STATUS) });
      await expect(useCase.execute(input)).rejects.toBeInstanceOf(UpdateUnavailableError);
      expect(ssoProvider.calls).toEqual([]);
    });

    it("a valid license lets the call through to the real ssoProvider", async () => {
      const ssoProvider = fakeSsoProvider(tenantId);
      const useCase = new UpdateOidcConfig({ ssoProvider, licenseStatusProvider: fakeLicenseStatusProvider(VALID_STATUS) });
      await expect(useCase.execute(input)).resolves.toMatchObject({ tenantId });
      expect(ssoProvider.calls).toEqual(["update"]);
    });
  });

  describe("DisableOidc", () => {
    const input = { actingRole: "admin" as const, tenantId };

    it("a disabled license denies the gate before the real ssoProvider is ever called", async () => {
      const ssoProvider = fakeSsoProvider(tenantId);
      const useCase = new DisableOidc({ ssoProvider, licenseStatusProvider: fakeLicenseStatusProvider(DISABLED_STATUS) });
      await expect(useCase.execute(input)).rejects.toBeInstanceOf(DisableUnavailableError);
      expect(ssoProvider.calls).toEqual([]);
    });

    it("a valid license lets the call through to the real ssoProvider", async () => {
      const ssoProvider = fakeSsoProvider(tenantId);
      const useCase = new DisableOidc({ ssoProvider, licenseStatusProvider: fakeLicenseStatusProvider(VALID_STATUS) });
      await expect(useCase.execute(input)).resolves.toBeUndefined();
      expect(ssoProvider.calls).toEqual(["disable"]);
    });
  });

  describe("GetOidcConfig", () => {
    const input = { actingRole: "admin" as const, tenantId };

    it("a disabled license denies the gate before the real ssoProvider is ever called, degrading to null", async () => {
      const ssoProvider = fakeSsoProvider(tenantId);
      const useCase = new GetOidcConfig({ ssoProvider, licenseStatusProvider: fakeLicenseStatusProvider(DISABLED_STATUS) });
      await expect(useCase.execute(input)).resolves.toBeNull();
      expect(ssoProvider.calls).toEqual([]);
    });

    it("a valid license lets the call through to the real ssoProvider", async () => {
      const ssoProvider = fakeSsoProvider(tenantId);
      const useCase = new GetOidcConfig({ ssoProvider, licenseStatusProvider: fakeLicenseStatusProvider(VALID_STATUS) });
      await expect(useCase.execute(input)).resolves.toBeNull();
      expect(ssoProvider.calls).toEqual(["getConfig"]);
    });
  });

  describe("ResolveLoginMethod", () => {
    it("a disabled license denies the gate AFTER delegating (no tenantId available before), degrading to {method:'password'}", async () => {
      const ssoProvider = fakeSsoProvider(tenantId);
      const useCase = new ResolveLoginMethod({ ssoProvider, licenseStatusProvider: fakeLicenseStatusProvider(DISABLED_STATUS) });
      await expect(useCase.execute({ email: adminEmail })).resolves.toEqual({ method: "password" });
      // The real provider WAS called (there's no tenantId to gate on
      // beforehand) — the gate denies its answer afterward.
      expect(ssoProvider.calls).toEqual(["resolveLoginMethod"]);
    });

    it("a valid license keeps the real ssoProvider's {method:'sso'} answer in effect", async () => {
      const ssoProvider = fakeSsoProvider(tenantId);
      const useCase = new ResolveLoginMethod({ ssoProvider, licenseStatusProvider: fakeLicenseStatusProvider(VALID_STATUS) });
      await expect(useCase.execute({ email: adminEmail })).resolves.toEqual({ method: "sso", startUrl: "https://idp.example.com/authorize" });
    });
  });

  describe("Login (isSsoEnforced)", () => {
    function buildLogin(licenseStatus: LicenseStatus, ssoProvider: SsoProvider & { calls: string[] }) {
      return new Login({
        userRepository,
        passwordHasher,
        sessionStore,
        secureTokenGenerator,
        clock,
        sessionTtlMs: SESSION_TTL_MS,
        ssoProvider,
        licenseStatusProvider: fakeLicenseStatusProvider(licenseStatus),
      });
    }

    it("a disabled license denies the gate before the real ssoProvider is ever called — password login proceeds despite SSO enforcement", async () => {
      const ssoProvider = fakeSsoProvider(tenantId, { isSsoEnforced: async () => { throw new Error("must not be called"); } });
      const login = buildLogin(DISABLED_STATUS, ssoProvider);
      const result = await login.execute({ email: adminEmail, password: ADMIN_PASSWORD });
      expect(result.ok).toBe(true);
      expect(ssoProvider.calls).toEqual([]);
    });

    it("a valid license lets the real ssoProvider's isSsoEnforced answer block password login", async () => {
      const ssoProvider = fakeSsoProvider(tenantId);
      const login = buildLogin(VALID_STATUS, ssoProvider);
      const result = await login.execute({ email: adminEmail, password: ADMIN_PASSWORD });
      expect(result).toEqual({ ok: false, reason: "sso_required" });
      expect(ssoProvider.calls).toEqual(["isSsoEnforced"]);
    });
  });

  describe("CompleteOidcLogin (completeLogin + linkProvisionedUser)", () => {
    function buildUseCase(licenseStatus: LicenseStatus, ssoProvider: SsoProvider & { calls: string[] }) {
      return new CompleteOidcLogin({
        ssoProvider,
        userRepository,
        sessionStore,
        secureTokenGenerator,
        clock,
        sessionTtlMs: SESSION_TTL_MS,
        licenseStatusProvider: fakeLicenseStatusProvider(licenseStatus),
      });
    }

    it("a disabled license denies the gate AFTER completeLogin resolves 'existing_identity' — never mints a session, never reaches the real user's findById", async () => {
      const ssoProvider = fakeSsoProvider(tenantId, {
        completeLogin: async () => {
          ssoProvider.calls.push("completeLogin");
          return { ok: true, resolution: "existing_identity", tenantId, userId: adminUserId };
        },
      });
      const useCase = buildUseCase(DISABLED_STATUS, ssoProvider);
      const result = await useCase.execute({ state: "s", authorizationCode: "c", redirectUri: "https://knowhow.example/callback" });
      expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
      expect(ssoProvider.calls).toEqual(["completeLogin"]);
    });

    it("a valid license lets an 'existing_identity' resolution mint a real session against the real, existing user", async () => {
      const ssoProvider = fakeSsoProvider(tenantId, {
        completeLogin: async () => {
          ssoProvider.calls.push("completeLogin");
          return { ok: true, resolution: "existing_identity", tenantId, userId: adminUserId };
        },
      });
      const useCase = buildUseCase(VALID_STATUS, ssoProvider);
      const result = await useCase.execute({ state: "s", authorizationCode: "c", redirectUri: "https://knowhow.example/callback" });
      expect(result.ok).toBe(true);
      expect(ssoProvider.calls).toEqual(["completeLogin"]);
    });

    it("'needs_provisioning': a disabled license denies the SECOND gate (linkProvisionedUser) — the real UserRepository.insert already ran (Design principle 4), but the plugin link never does", async () => {
      const newEmployeeEmail = `jit-${randomUUID()}@acme.test`;
      const ssoProvider = fakeSsoProvider(tenantId, {
        completeLogin: async () => {
          ssoProvider.calls.push("completeLogin");
          return { ok: true, resolution: "needs_provisioning", tenantId, email: newEmployeeEmail, subject: `sub-${randomUUID()}` };
        },
      });
      // `CompleteOidcLogin.execute` runs the license gate TWICE — once
      // immediately after `completeLogin` resolves (before even looking at
      // `resolution`), and again immediately before `linkProvisionedUser`
      // for the `needs_provisioning` branch specifically. A single static
      // license status can't isolate which gate denies: valid on BOTH calls
      // never reaches the second gate under test, and disabled on BOTH
      // calls denies at the FIRST gate before `UserRepository.insert` ever
      // runs, which would make this test's own "insert already happened"
      // assertion false, not true. This sequenced fake answers valid on the
      // first call (passing the first gate) and disabled from the second
      // call onward (denying specifically the second, `linkProvisionedUser`
      // gate) — the only way to isolate the property this test exists to
      // prove.
      let getStatusCalls = 0;
      const sequencedLicenseStatusProvider: Pick<LicenseStatusProvider, "getStatus"> = {
        getStatus: async () => {
          getStatusCalls += 1;
          return getStatusCalls === 1 ? VALID_STATUS : DISABLED_STATUS;
        },
      };
      const useCase = new CompleteOidcLogin({
        ssoProvider,
        userRepository,
        sessionStore,
        secureTokenGenerator,
        clock,
        sessionTtlMs: SESSION_TTL_MS,
        licenseStatusProvider: sequencedLicenseStatusProvider,
      });
      const result = await useCase.execute({ state: "s", authorizationCode: "c", redirectUri: "https://knowhow.example/callback" });
      expect(result).toEqual({ ok: false, reason: "idp_unavailable" });
      expect(getStatusCalls).toBe(2);
      // insert happened (real DB row now exists — JIT-provisioning's own
      // ordering guarantee holds even under a denied second gate), but
      // linkProvisionedUser on the plugin was never reached.
      expect(ssoProvider.calls).toEqual(["completeLogin"]);
      const inserted = await userRepository.findByEmail(newEmployeeEmail);
      expect(inserted).not.toBeNull();
      expect(inserted?.passwordHash).toBeNull();
    });
  });
});
