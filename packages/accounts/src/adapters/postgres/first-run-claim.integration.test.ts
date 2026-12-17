// Integration suite for the first-run claim (docs/plans/plan-first-run.md
// Phase 1; rule-testing rule 7 — real Postgres, never a mock). Proves what a
// fake cannot: that the two advisory locks (tenancy's provisionSoleTenant,
// accounts' insertFirstAdmin) make concurrent claimants with DIFFERENT keys
// and emails yield exactly one tenant and one user, and that
// accounts.any_user_exists() works with no tenant context. Row mapping and
// SQL shape are unit concerns (pg-user-repository.test.ts).
//
// Applies the real tenancy and accounts migration files verbatim. Needs the
// dedicated test database (`just test-integration`).

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PgTenantProvisioner } from "@knowhow/tenancy";
import type { AccessLevel, TenantConfigStatus } from "@knowhow/wiki";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { RegisterAccount } from "../../app/register-account.js";
import { InstallClaimedError } from "../../domain/errors.js";
import { PgUserRepository } from "./pg-user-repository.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNTS_MIGRATIONS = path.join(CURRENT_DIR, "migrations");
const TENANCY_MIGRATIONS = path.join(CURRENT_DIR, "../../../../tenancy/src/adapters/postgres/migrations");

const connection = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function applyAll(client: Client, dir: string): Promise<unknown> {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .reduce<Promise<unknown>>((chain, f) => chain.then(() => client.query(readFileSync(path.join(dir, f), "utf-8"))), Promise.resolve());
}

describe("first-run claim — real Postgres", () => {
  const client = new Client(connection);
  const pool = new Pool({ ...connection, max: 12 });

  beforeAll(async () => {
    await client.connect();
    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE; DROP SCHEMA IF EXISTS tenancy CASCADE;");
    await applyAll(client, TENANCY_MIGRATIONS);
    await applyAll(client, ACCOUNTS_MIGRATIONS);
  });

  afterAll(async () => {
    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE; DROP SCHEMA IF EXISTS tenancy CASCADE;");
    await client.end();
    await pool.end();
  });

  function registerAccount(): RegisterAccount {
    return new RegisterAccount({
      tenantProvisioner: new PgTenantProvisioner(pool, pool),
      userRepository: new PgUserRepository(pool, pool),
      passwordHasher: { hash: async (p) => `hashed:${p}`, verify: async () => true },
      clock: { now: () => new Date() },
      wikiIngressIssuer: { provision: async (i) => ({ id: "w", tenantId: i.tenantId, ingressKey: i.ingressKey }) },
      wikiTenantConfigWriter: {
        getTenantConfig: async () => null,
        upsertTenantConfig: async (tenantId: string, accessLevel: AccessLevel, status: TenantConfigStatus) => ({ tenantId, accessLevel, status, createdAt: "x", updatedAt: "x" }),
      },
    });
  }

  it("any_user_exists() answers with no tenant context, false then true", async () => {
    const repo = new PgUserRepository(client, pool);
    await expect(repo.anyUserExists()).resolves.toBe(false);

    const { rows } = await client.query<{ id: string }>("INSERT INTO tenancy.tenant (key, name) VALUES ('probe', 'Probe') RETURNING id");
    await client.query("INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, 'probe@x.test', 'h', 'member')", [rows[0]!.id]);

    await expect(repo.anyUserExists()).resolves.toBe(true);
    await client.query("DELETE FROM accounts.user; DELETE FROM tenancy.tenant;");
  });

  it("concurrent claims with different keys and emails yield exactly one tenant and one admin", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        registerAccount().execute({ companyKey: `co-${i}`, companyName: `Co ${i}`, adminEmail: `admin${i}@co${i}.test`, adminPassword: "long-enough-pw" }),
      ),
    );

    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost.length).toBe(7);
    for (const r of lost) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(InstallClaimedError);
    }
    const counts = await client.query<{ tenants: number; users: number; admins: number }>(
      "SELECT (SELECT count(*)::int FROM tenancy.tenant) AS tenants, (SELECT count(*)::int FROM accounts.user) AS users, (SELECT count(*)::int FROM accounts.user WHERE role = 'admin') AS admins",
    );
    expect(counts.rows[0]).toEqual({ tenants: 1, users: 1, admins: 1 });
  });

  it("refuses a later claim without creating a second tenant", async () => {
    await expect(
      registerAccount().execute({ companyKey: "late", companyName: "Late", adminEmail: "late@late.test", adminPassword: "long-enough-pw" }),
    ).rejects.toBeInstanceOf(InstallClaimedError);
    const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM tenancy.tenant");
    expect(rows[0]!.n).toBe(1);
  });
});
