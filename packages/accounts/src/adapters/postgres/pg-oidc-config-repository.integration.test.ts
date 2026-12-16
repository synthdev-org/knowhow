// Integration test for PgOidcConfigRepository (docs/rules/rule-testing.md
// rule 7; plan-sso-delivery.md Phase 2 Tests — "pg-oidc-config-repository.ts
// against real Postgres: RLS blocks cross-tenant reads on the management
// path; the nullable-password_hash migration doesn't break any existing
// row" [that check is Phase 4's own migration, not this one]; "the
// UNIQUE(tenant_id) constraint on oidc_config actually rejects a second
// active config"; "allowed_email_domain's CITEXT comparison is genuinely
// case-insensitive"). Real dependency only — connects to the actual compose
// Postgres container, applies accounts/'s OWN real migration files verbatim
// (readFileSync, in filename order), same convention as the sibling
// accounts-management.integration.test.ts (kept separate from that file —
// see this file's own scope note below).
//
// Scope note: NOT folded into accounts-management.integration.test.ts. That
// suite's own header comment scopes it to the four ORIGINAL tables' shared
// bootstrapping-resolution property (a SECURITY DEFINER function reachable
// with no tenant context) — `accounts.oidc_config` has no such function in
// this phase (R7/R10's resolvers are Phase 4's addition), so this table's
// concerns (UNIQUE constraint, CITEXT comparison, ordinary management-path
// RLS) are genuinely different properties, not a subset of that suite's own.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SET_LOCAL_TENANT_ID_SQL } from "@knowhow/tenancy";

import { UpdateOidcConfig } from "../../app/update-oidc-config.js";
import { OidcClientSecretCipher } from "../crypto/oidc-client-secret-cipher.js";
import { OidcConfigAlreadyExistsError, OidcConfigNotFoundError, OidcDomainTakenError, ValidationError } from "../../domain/errors.js";
import { PgOidcConfigRepository } from "./pg-oidc-config-repository.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(CURRENT_DIR, "migrations");
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

const ROLE = "accounts_oidc_config_rls_test_role";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function fixtureCiphertext(): Buffer {
  return Buffer.from("fixture-ciphertext-not-real-crypto");
}

const EXCHANGED = { issuer: "https://idp.example.com", clientId: "client", clientSecretCiphertext: fixtureCiphertext() };

describe("accounts/adapters/postgres — PgOidcConfigRepository — real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);

  const tenantA = randomUUID();
  const tenantB = randomUUID();

  beforeAll(async () => {
    await setupClient.connect();

    // accounts/ owns exactly this schema (architecture rule 11) — drop only
    // its own schema for idempotency across repeated local runs.
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");

    const { rows: tenancyTenantRows } = await setupClient.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyTenantRows[0]?.exists) {
      await setupClient.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }
    await setupClient.query(
      "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Oidc Test Tenant A'), ($3, $4, 'Oidc Test Tenant B');",
      [tenantA, `oidc-test-tenant-a-${tenantA}`, tenantB, `oidc-test-tenant-b-${tenantB}`],
    );

    // The exact production artifacts — every accounts/ migration read and
    // applied verbatim in filename order, same as the sibling suite.
    for (const filename of readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      await setupClient.query(readFileSync(path.join(MIGRATIONS_DIR, filename), "utf-8"));
    }

    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT USAGE ON SCHEMA accounts TO ${ROLE};`);
    await setupClient.query(`GRANT SELECT, INSERT, UPDATE ON accounts.oidc_config TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2);", [tenantA, tenantB]);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates accounts.oidc_config with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relname = 'oidc_config' AND relnamespace = 'accounts'::regnamespace;`,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.relrowsecurity).toBe(true);
      expect(rows[0]?.relforcerowsecurity).toBe(true);
    });
  });

  describe("PgOidcConfigRepository — behavior against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    // Phase 4 adds `findByAllowedDomain`'s bootstrapping-resolution
    // constructor param — same `(resolutionClient, pool)` two-arg shape as
    // PgUserRepository, satisfied here by the same pool object for both
    // (pg's `Pool` structurally satisfies both `PgClient` and `PgPool`).
    const repository = new PgOidcConfigRepository(pool, pool);

    afterAll(async () => {
      await pool.end();
    });

    it("insert then findByTenantId round-trips every public field, never the secret", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Round Trip Tenant');", [
        tenantId,
        `round-trip-${tenantId}`,
      ]);

      const inserted = await repository.insert({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client-abc",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: `${tenantId}.example.com`,
      });

      expect(inserted).toMatchObject({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client-abc",
        allowedEmailDomain: `${tenantId}.example.com`,
        ssoEnforced: false,
        hasBeenUsedSuccessfully: false,
        status: "active",
      });
      expect(Object.keys(inserted)).not.toContain("clientSecretCiphertext");

      const found = await repository.findByTenantId(tenantId);
      expect(found).toEqual(inserted);
    });

    it("findByTenantId returns null for a tenant that has never configured OIDC", async () => {
      const found = await repository.findByTenantId(randomUUID());
      expect(found).toBeNull();
    });

    it("R3: UNIQUE(tenant_id) rejects a second insert for the same tenant with a typed OidcConfigAlreadyExistsError", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Dup Tenant');", [
        tenantId,
        `dup-${tenantId}`,
      ]);

      await repository.insert({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client-1",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: `${tenantId}.example.com`,
      });

      await expect(
        repository.insert({
          tenantId,
          issuer: "https://idp2.example.com",
          clientId: "client-2",
          clientSecretCiphertext: fixtureCiphertext(),
          allowedEmailDomain: `${tenantId}.example.com`,
        }),
      ).rejects.toBeInstanceOf(OidcConfigAlreadyExistsError);
    });

    it("update replaces every mutable field for the tenant's existing row", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Update Tenant');", [
        tenantId,
        `update-${tenantId}`,
      ]);
      await repository.insert({
        tenantId,
        issuer: "https://old-idp.example.com",
        clientId: "old-client",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: "old.example.com",
      });

      const updated = await repository.update({
        tenantId,
        issuer: "https://new-idp.example.com",
        clientId: "new-client",
        clientSecretCiphertext: Buffer.from("new-ciphertext"),
        allowedEmailDomain: "new.example.com",
      });

      expect(updated).toMatchObject({
        tenantId,
        issuer: "https://new-idp.example.com",
        clientId: "new-client",
        allowedEmailDomain: "new.example.com",
      });
    });

    it("update throws OidcConfigNotFoundError when the tenant has no config yet", async () => {
      await expect(
        repository.update({
          tenantId: randomUUID(),
          issuer: "https://idp.example.com",
          clientId: "client",
          clientSecretCiphertext: fixtureCiphertext(),
          allowedEmailDomain: "acme.com",
        }),
      ).rejects.toBeInstanceOf(OidcConfigNotFoundError);
    });

    it("update with a null secret keeps it and the tested flag, and refuses a changed provider", async () => {
      const tenantId = await newTenant();
      const domain = `${tenantId}.example.com`;
      await repository.insert(record(tenantId, domain));
      await repository.markUsedSuccessfully(tenantId, { ...EXCHANGED, allowedEmailDomain: domain });
      const stored = await repository.findClientSecretCiphertext(tenantId);

      const kept = await repository.update({ ...record(tenantId, domain), clientSecretCiphertext: null, ssoEnforced: true });

      expect(kept).toMatchObject({ ssoEnforced: true, hasBeenUsedSuccessfully: true, wasEnforced: false });
      // Each write reports the enforcement it replaced, so lifting it counts once.
      expect(await repository.update({ ...record(tenantId, domain), clientSecretCiphertext: null })).toMatchObject({ wasEnforced: true });
      expect(await repository.disable(tenantId)).toBe(true);
      expect(await repository.disable(tenantId)).toBe(false);
      await repository.update({ ...record(tenantId, domain), clientSecretCiphertext: null });
      expect(await repository.findClientSecretCiphertext(tenantId)).toEqual(stored);
      await expect(repository.update({ ...record(tenantId, domain), clientId: "other", clientSecretCiphertext: null })).rejects.toBeInstanceOf(ValidationError);
    });

    it("disable sets status to disabled, idempotently across repeat calls", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Disable Tenant');", [
        tenantId,
        `disable-${tenantId}`,
      ]);
      await repository.insert({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: `${tenantId}.example.com`,
      });

      await repository.disable(tenantId);
      const afterFirstDisable = await repository.findByTenantId(tenantId);
      expect(afterFirstDisable?.status).toBe("disabled");

      await expect(repository.disable(tenantId)).resolves.toBe(false);
      const afterSecondDisable = await repository.findByTenantId(tenantId);
      expect(afterSecondDisable?.status).toBe("disabled");
    });

    it("disable throws OidcConfigNotFoundError when the tenant has no config yet", async () => {
      await expect(repository.disable(randomUUID())).rejects.toBeInstanceOf(OidcConfigNotFoundError);
    });

    it("R11: markUsedSuccessfully flips has_been_used_successfully to true, idempotently across repeat calls", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Mark Used Tenant');", [
        tenantId,
        `mark-used-${tenantId}`,
      ]);
      const inserted = await repository.insert({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: `${tenantId}.example.com`,
      });
      expect(inserted.hasBeenUsedSuccessfully).toBe(false);

      await repository.markUsedSuccessfully(tenantId, { ...EXCHANGED, allowedEmailDomain: (await repository.findByTenantId(tenantId))!.allowedEmailDomain });
      const afterFirstMark = await repository.findByTenantId(tenantId);
      expect(afterFirstMark?.hasBeenUsedSuccessfully).toBe(true);

      // The adapter's own WHERE has_been_used_successfully = false guard
      // (see pg-oidc-config-repository.ts) means a second call is a no-op
      // UPDATE — proven here by updated_at staying put, not just by the
      // flag remaining true (which a naive unconditional UPDATE would also
      // satisfy).
      await repository.markUsedSuccessfully(tenantId, { ...EXCHANGED, allowedEmailDomain: (await repository.findByTenantId(tenantId))!.allowedEmailDomain });
      const afterSecondMark = await repository.findByTenantId(tenantId);
      expect(afterSecondMark?.hasBeenUsedSuccessfully).toBe(true);
      expect(afterSecondMark?.updatedAt).toBe(afterFirstMark?.updatedAt);
    });

    it.each([
      ["issuer", { ...EXCHANGED, issuer: "https://old-idp.example.com" }],
      ["client id", { ...EXCHANGED, clientId: "old-client" }],
      ["domain", { ...EXCHANGED, allowedEmailDomain: "old.example.com" }],
      ["client secret", { ...EXCHANGED, clientSecretCiphertext: Buffer.from("old-ciphertext") }],
    ])("markUsedSuccessfully after the %s changed leaves the config untested", async (_what, stale) => {
      const tenantId = await newTenant();
      await repository.insert(record(tenantId, `${tenantId}.example.com`));

      await repository.markUsedSuccessfully(tenantId, { allowedEmailDomain: `${tenantId}.example.com`, ...stale });

      expect((await repository.findByTenantId(tenantId))?.hasBeenUsedSuccessfully).toBe(false);
    });

    it("markUsedSuccessfully on a tenant with no config is a no-op, not an error", async () => {
      await expect(repository.markUsedSuccessfully(randomUUID(), { ...EXCHANGED, allowedEmailDomain: "acme.com" })).resolves.toBeUndefined();
    });

    it("insert stamps createdAt/updatedAt with genuine, parseable ISO-8601 timestamps (not just any truthy value)", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Timestamp Tenant');", [
        tenantId,
        `timestamp-${tenantId}`,
      ]);
      const before = Date.now();

      const inserted = await repository.insert({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: `${tenantId}.example.com`,
      });

      const after = Date.now();
      expect(typeof inserted.createdAt).toBe("string");
      expect(typeof inserted.updatedAt).toBe("string");
      const createdAtMs = new Date(inserted.createdAt).getTime();
      const updatedAtMs = new Date(inserted.updatedAt).getTime();
      expect(Number.isNaN(createdAtMs)).toBe(false);
      expect(Number.isNaN(updatedAtMs)).toBe(false);
      expect(createdAtMs).toBeGreaterThanOrEqual(before - 1000);
      expect(createdAtMs).toBeLessThanOrEqual(after + 1000);
      expect(updatedAtMs).toBeGreaterThanOrEqual(before - 1000);
      expect(updatedAtMs).toBeLessThanOrEqual(after + 1000);
    });

    it("insert on a non-existent tenant surfaces the raw foreign-key-violation error, NOT OidcConfigAlreadyExistsError (proves the unique-violation catch guard actually discriminates by error code)", async () => {
      const nonExistentTenantId = randomUUID();
      const attempt = repository.insert({
        tenantId: nonExistentTenantId,
        issuer: "https://idp.example.com",
        clientId: "client",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: `${nonExistentTenantId}.example.com`,
      });

      await expect(attempt).rejects.not.toBeInstanceOf(OidcConfigAlreadyExistsError);
      await expect(attempt).rejects.toThrow(/violates foreign key constraint/);
    });

    it("update with ssoEnforced explicitly true actually flips the stored value (proves ?? , not && , gates the COALESCE param)", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Sso Enforced Tenant');", [
        tenantId,
        `sso-enforced-${tenantId}`,
      ]);
      const inserted = await repository.insert({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: `${tenantId}.example.com`,
      });
      expect(inserted.ssoEnforced).toBe(false);

      await repository.markUsedSuccessfully(tenantId, { ...EXCHANGED, allowedEmailDomain: (await repository.findByTenantId(tenantId))!.allowedEmailDomain });
      const updated = await repository.update({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: `${tenantId}.example.com`,
        ssoEnforced: true,
      });

      expect(updated.ssoEnforced).toBe(true);
    });

    it("update never enforces an untested config, even when the caller asks (UpdateOidcConfig's own check can be stale)", async () => {
      const tenantId = await newTenant();
      const domain = `${tenantId}.example.com`;
      await repository.insert(record(tenantId, domain));

      const updated = await repository.update({ ...record(tenantId, domain), ssoEnforced: true });

      expect(updated).toMatchObject({ ssoEnforced: false, hasBeenUsedSuccessfully: false });
    });

    it("a different secret clears tested and enforcement; the same secret retyped keeps both (real cipher)", async () => {
      const tenantId = await newTenant();
      const domain = `${tenantId}.example.com`;
      const cipher = new OidcClientSecretCipher({ key: randomBytes(32) });
      const useCase = new UpdateOidcConfig({
        oidcConfigRepository: repository,
        oidcClient: { discover: async () => ({ ok: true, document: { issuer: EXCHANGED.issuer, authorizationEndpoint: "a", tokenEndpoint: "t", jwksUri: "j" } }) },
        clientSecretCipher: cipher,
      });
      const save = (clientSecret: string, ssoEnforced?: boolean) =>
        useCase.execute({ actingRole: "admin", tenantId, issuer: EXCHANGED.issuer, clientId: EXCHANGED.clientId, clientSecret, allowedEmailDomain: domain, ssoEnforced });
      await repository.insert({ ...record(tenantId, domain), clientSecretCiphertext: cipher.encrypt("first") });
      const exchanged = { ...EXCHANGED, allowedEmailDomain: domain, clientSecretCiphertext: (await repository.findClientSecretCiphertext(tenantId))! };
      await repository.markUsedSuccessfully(tenantId, exchanged);
      await save("first", true);

      await expect(save("first")).resolves.toMatchObject({ hasBeenUsedSuccessfully: true, ssoEnforced: true });
      await expect(save("second", true)).resolves.toMatchObject({ hasBeenUsedSuccessfully: false, ssoEnforced: false });
      // A sign-in that exchanged with the old secret and finishes now.
      await repository.markUsedSuccessfully(tenantId, exchanged);
      expect((await repository.findByTenantId(tenantId))?.hasBeenUsedSuccessfully).toBe(false);
    });

    it("update with ssoEnforced omitted preserves the previously stored value, unchanged", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Sso Preserve Tenant');", [
        tenantId,
        `sso-preserve-${tenantId}`,
      ]);
      await repository.insert({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: `${tenantId}.example.com`,
      });
      await repository.markUsedSuccessfully(tenantId, { ...EXCHANGED, allowedEmailDomain: (await repository.findByTenantId(tenantId))!.allowedEmailDomain });
      await repository.update({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: `${tenantId}.example.com`,
        ssoEnforced: true,
      });

      const updatedAgain = await repository.update({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: `${tenantId}.example.com`,
      });

      expect(updatedAgain.ssoEnforced).toBe(true);
    });

    async function newTenant(): Promise<string> {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Claim Tenant');", [tenantId, `claim-${tenantId}`]);
      return tenantId;
    }

    function record(tenantId: string, allowedEmailDomain: string, issuer = "https://idp.example.com", clientId = "client") {
      return { tenantId, issuer, clientId, clientSecretCiphertext: fixtureCiphertext(), allowedEmailDomain };
    }

    it("rejects a second tenant's claim on the same domain, on insert and on update, whatever the casing", async () => {
      const domain = `${randomUUID()}.example.com`;
      const second = await newTenant();
      await repository.insert(record(await newTenant(), domain));

      await expect(repository.insert(record(second, domain.toUpperCase()))).rejects.toBeInstanceOf(OidcDomainTakenError);
      await repository.insert(record(second, `other-${domain}`));
      await expect(repository.update(record(second, domain))).rejects.toBeInstanceOf(OidcDomainTakenError);
    });

    it("a disabled config frees its domain, stops resolving, and saving it again re-enables it", async () => {
      const domain = `${randomUUID()}.example.com`;
      const first = await newTenant();
      const second = await newTenant();
      await repository.insert(record(first, domain));
      await repository.markUsedSuccessfully(first, { ...EXCHANGED, allowedEmailDomain: (await repository.findByTenantId(first))!.allowedEmailDomain });
      await repository.update({ ...record(first, domain), ssoEnforced: true });

      await repository.disable(first);
      expect(await repository.findByAllowedDomain(domain)).toBeNull();
      await repository.insert(record(second, domain));
      await expect(repository.update(record(first, domain))).rejects.toBeInstanceOf(OidcDomainTakenError);

      await repository.disable(second);
      const reEnabled = await repository.update({ ...record(first, domain), ssoEnforced: true });
      expect(reEnabled).toMatchObject({ status: "active", ssoEnforced: false, hasBeenUsedSuccessfully: false });
    });

    it.each([
      ["issuer", "https://new-idp.example.com", "client"],
      ["client id", "https://idp.example.com", "new-client"],
    ])("changing the %s clears 'tested' and enforcement even when the caller asks to enforce", async (_what, issuer, clientId) => {
      const tenantId = await newTenant();
      const domain = `${tenantId}.example.com`;
      await repository.insert(record(tenantId, domain));
      await repository.markUsedSuccessfully(tenantId, { ...EXCHANGED, allowedEmailDomain: (await repository.findByTenantId(tenantId))!.allowedEmailDomain });
      await repository.update({ ...record(tenantId, domain), ssoEnforced: true });

      const updated = await repository.update({ ...record(tenantId, domain, issuer, clientId), ssoEnforced: true });

      expect(updated).toMatchObject({ ssoEnforced: false, hasBeenUsedSuccessfully: false });
    });

    it("changing the domain clears 'tested' and enforcement, but changing only its case does not", async () => {
      const tenantId = await newTenant();
      const domain = `${tenantId}.example.com`;
      await repository.insert(record(tenantId, domain));
      await repository.markUsedSuccessfully(tenantId, { ...EXCHANGED, allowedEmailDomain: domain.toUpperCase() });
      await repository.update({ ...record(tenantId, domain), ssoEnforced: true });

      const sameDomain = await repository.update(record(tenantId, domain.toUpperCase()));
      expect(sameDomain).toMatchObject({ ssoEnforced: true, hasBeenUsedSuccessfully: true });

      const otherDomain = await repository.update({ ...record(tenantId, `new-${domain}`), ssoEnforced: true });
      expect(otherDomain).toMatchObject({ ssoEnforced: false, hasBeenUsedSuccessfully: false });
    });

    it("findByAllowedDomain resolves the config whose allowed_email_domain matches, via the SECURITY DEFINER resolver function", async () => {
      const tenantId = randomUUID();
      const uniqueDomain = `resolve-${tenantId}.example.com`;
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Resolve Domain Tenant');", [
        tenantId,
        `resolve-domain-${tenantId}`,
      ]);
      const inserted = await repository.insert({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client",
        clientSecretCiphertext: fixtureCiphertext(),
        allowedEmailDomain: uniqueDomain,
      });

      const resolved = await repository.findByAllowedDomain(uniqueDomain);

      expect(resolved).toEqual(inserted);
    });

    it("findByAllowedDomain returns null when no config's allowed_email_domain matches", async () => {
      const resolved = await repository.findByAllowedDomain(`no-such-domain-${randomUUID()}.example.com`);
      expect(resolved).toBeNull();
    });

    it("findClientSecretCiphertext returns the exact ciphertext bytes stored at insert time", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Ciphertext Tenant');", [
        tenantId,
        `ciphertext-${tenantId}`,
      ]);
      const ciphertext = Buffer.from("distinctive-ciphertext-bytes");
      await repository.insert({
        tenantId,
        issuer: "https://idp.example.com",
        clientId: "client",
        clientSecretCiphertext: ciphertext,
        allowedEmailDomain: `${tenantId}.example.com`,
      });

      const found = await repository.findClientSecretCiphertext(tenantId);

      expect(found).toEqual(ciphertext);
    });

    it("findClientSecretCiphertext returns null (not throws) for a tenant with no config row", async () => {
      const found = await repository.findClientSecretCiphertext(randomUUID());
      expect(found).toBeNull();
    });

    // insert()'s `if (!row) throw ...` guard is defensive code that a plain
    // `INSERT ... VALUES ... RETURNING` can never trigger on its own (a
    // successful INSERT always RETURNs exactly one row; a failed one throws
    // before reaching this code). A real (not mocked — rule-testing.md rule
    // 7) BEFORE INSERT trigger that RETURNs NULL for a sentinel value is the
    // one genuine Postgres mechanism that suppresses the row while still
    // letting the statement "succeed" with zero RETURNING rows — this is
    // what actually exercises the branch, not a fake/mock at the port.
    describe("insert's defensive no-row guard — real Postgres BEFORE INSERT trigger suppression", () => {
      const sentinelIssuer = "https://suppress-insert.sentinel.test";

      beforeAll(async () => {
        await setupClient.query(`
          CREATE OR REPLACE FUNCTION accounts.suppress_oidc_config_test_insert() RETURNS TRIGGER AS $$
          BEGIN
            IF NEW.issuer = '${sentinelIssuer}' THEN
              RETURN NULL;
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `);
        await setupClient.query(`
          CREATE TRIGGER suppress_oidc_config_test_insert_trigger
          BEFORE INSERT ON accounts.oidc_config
          FOR EACH ROW EXECUTE FUNCTION accounts.suppress_oidc_config_test_insert();
        `);
      });

      afterAll(async () => {
        await setupClient.query(
          "DROP TRIGGER IF EXISTS suppress_oidc_config_test_insert_trigger ON accounts.oidc_config;",
        );
        await setupClient.query("DROP FUNCTION IF EXISTS accounts.suppress_oidc_config_test_insert();");
      });

      it("insert throws a generic Error when the INSERT...RETURNING genuinely yields no row", async () => {
        const tenantId = randomUUID();
        await setupClient.query(
          "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Suppressed Insert Tenant');",
          [tenantId, `suppressed-insert-${tenantId}`],
        );

        await expect(
          repository.insert({
            tenantId,
            issuer: sentinelIssuer,
            clientId: "client",
            clientSecretCiphertext: fixtureCiphertext(),
            allowedEmailDomain: `${tenantId}.example.com`,
          }),
        ).rejects.toThrow("accounts.oidc_config insert returned no row");
      });
    });
  });

  describe("allowed_email_domain — CITEXT is genuinely case-insensitive", () => {
    it("a row inserted with one casing is found by a differently-cased comparison", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Citext Tenant');", [
        tenantId,
        `citext-${tenantId}`,
      ]);
      await setupClient.query(
        `INSERT INTO accounts.oidc_config (tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain)
         VALUES ($1, 'https://idp.example.com', 'client', $2, 'CiText.com');`,
        [tenantId, fixtureCiphertext()],
      );

      // `SET search_path` to include `accounts` before comparing — CITEXT's
      // own `=` operator (like its type) is installed INTO the `accounts`
      // schema (0001_accounts_schema.sql's own header comment: "CREATE
      // EXTENSION citext SCHEMA accounts"), and — confirmed empirically
      // while writing this test — unqualified operator lookup for `=`
      // depends on search_path exactly like unqualified function-name
      // lookup: without `accounts` in scope, Postgres falls back to a
      // generic case-SENSITIVE `text` `=`, silently. The real consumer
      // (Phase 4's `resolve_oidc_config_by_domain` SECURITY DEFINER
      // function) always pins `SET search_path = accounts, pg_catalog`
      // itself (0001's own resolver functions already establish this
      // pattern) — this test mirrors that exact real-usage precondition
      // rather than asserting a property that only holds by accident of a
      // particular session's default search_path.
      await setupClient.query("SET search_path TO accounts, public;");
      try {
        const { rows } = await setupClient.query(
          "SELECT id FROM accounts.oidc_config WHERE tenant_id = $1 AND allowed_email_domain = $2;",
          [tenantId, "citext.com"],
        );

        expect(rows).toHaveLength(1);
      } finally {
        await setupClient.query("SET search_path TO DEFAULT;");
      }
    });
  });

  describe("migration 0007 over existing duplicate claims", () => {
    // A non-superuser, non-BYPASSRLS owner: a superuser would skip RLS and
    // hide a data step that cannot run without NO FORCE.
    const OWNER = "accounts_oidc_config_owner_test_role";

    afterAll(async () => {
      await setupClient.query("RESET ROLE;");
      await setupClient.query("ALTER TABLE accounts.oidc_config OWNER TO CURRENT_USER;");
      await setupClient.query("ALTER FUNCTION accounts.resolve_oidc_config_by_domain(accounts.citext) OWNER TO CURRENT_USER;");
      await setupClient.query(`DROP OWNED BY ${OWNER};`);
      await setupClient.query(`DROP ROLE ${OWNER};`);
    });

    it("disables and un-enforces every claimant of a shared domain, leaves others alone, and leaves RLS forced", async () => {
      await setupClient.query("DROP INDEX accounts.oidc_config_active_domain_key;");
      const [dupA, dupB, single] = [randomUUID(), randomUUID(), randomUUID()];
      for (const [tenantId, domain] of [
        [dupA, "Shared.example.com"],
        [dupB, "shared.example.com"],
        [single, "single.example.com"],
      ] as const) {
        await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Dup Claim');", [tenantId, `dup-claim-${tenantId}`]);
        await setupClient.query(
          `INSERT INTO accounts.oidc_config (tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain, sso_enforced)
           VALUES ($1, 'https://idp.example.com', 'client', $2, $3, true);`,
          [tenantId, fixtureCiphertext(), domain],
        );
      }
      await setupClient.query(`CREATE ROLE ${OWNER} NOLOGIN;`);
      await setupClient.query(`GRANT USAGE, CREATE ON SCHEMA accounts TO ${OWNER};`);
      await setupClient.query(`ALTER TABLE accounts.oidc_config OWNER TO ${OWNER};`);
      await setupClient.query(`ALTER FUNCTION accounts.resolve_oidc_config_by_domain(accounts.citext) OWNER TO ${OWNER};`);

      await setupClient.query(`SET ROLE ${OWNER};`);
      await setupClient.query(readFileSync(path.join(MIGRATIONS_DIR, "0007_accounts_oidc_domain_claim.sql"), "utf-8"));
      await setupClient.query("RESET ROLE;");

      const { rows } = await setupClient.query<{ tenant_id: string; status: string; sso_enforced: boolean }>(
        "SELECT tenant_id, status, sso_enforced FROM accounts.oidc_config WHERE tenant_id = ANY($1::uuid[]);",
        [[dupA, dupB, single]],
      );
      const byTenant = new Map(rows.map((row) => [row.tenant_id, [row.status, row.sso_enforced]]));
      expect(byTenant.get(dupA)).toEqual(["disabled", false]);
      expect(byTenant.get(dupB)).toEqual(["disabled", false]);
      expect(byTenant.get(single)).toEqual(["active", true]);

      const { rows: rls } = await setupClient.query<{ relforcerowsecurity: boolean }>(
        "SELECT relforcerowsecurity FROM pg_class WHERE oid = 'accounts.oidc_config'::regclass;",
      );
      expect(rls[0]?.relforcerowsecurity).toBe(true);
    });
  });

  describe("cross-tenant RLS case (mandatory) — reuses tenancy's Phase-1 template", () => {
    beforeAll(async () => {
      await setupClient.query(
        `INSERT INTO accounts.oidc_config (tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain)
         VALUES ($1, 'https://idp-a.example.com', 'client-a', $3, 'acme-a.com'),
                ($2, 'https://idp-b.example.com', 'client-b', $3, 'acme-b.com');`,
        [tenantA, tenantB, fixtureCiphertext()],
      );
    });

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantA]);

        const { rows } = await setupClient.query<{ issuer: string }>(
          "SELECT issuer FROM accounts.oidc_config WHERE issuer LIKE 'https://idp-%';",
        );

        expect(rows).toEqual([{ issuer: "https://idp-a.example.com" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing on a reused connection", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here.

        await expect(
          setupClient.query("SELECT issuer FROM accounts.oidc_config WHERE issuer LIKE 'https://idp-%';"),
        ).rejects.toThrow(/invalid input syntax for type uuid/);
      } finally {
        await setupClient.query("ROLLBACK");
      }
    });

    it("does not leak tenant A's scope into a later transaction scoped to tenant B", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantB]);

        const { rows } = await setupClient.query<{ issuer: string }>(
          "SELECT issuer FROM accounts.oidc_config WHERE issuer LIKE 'https://idp-%';",
        );

        expect(rows).toEqual([{ issuer: "https://idp-b.example.com" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });
  });
});
