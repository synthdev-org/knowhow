// The one per-adapter integration suite for PgTenantProvisioner
// (docs/rules/rule-testing.md rule 7 — real dependency only, connects to the
// actual compose Postgres container, never a mock; mirrors
// rls-isolation.integration.test.ts's Client-from-env-vars/beforeAll/afterAll
// structure). Applies tenancy/'s OWN real migration file verbatim (not a
// hand-copied duplicate) so this suite proves the artifact that actually
// ships, not a parallel description of it — same reasoning
// identity-resolution.integration.test.ts already documents for reading
// another module's migration file.
//
// Proves BOTH port contracts (domain/tenant-provisioner.ts) against real
// Postgres `ON CONFLICT` resolution, which a fake `PgClient`
// (pg-tenant-provisioner.test.ts) cannot exercise:
//   - Idempotency: calling `provision` twice with the SAME `key` — even with
//     a different `name` on the second call — returns the SAME tenant `id`
//     both times, never errors, and never overwrites the row's original
//     `name`.
//   - Creation-observability (the security-load-bearing half — accounts/'s
//     `RegisterAccount` rejects registration on `created: false` to prevent
//     dormant-tenant takeover): only the FIRST call for a key reports
//     `created: true`; every later call reports `created: false`.
//
// Judgment call, same as identity-resolution.integration.test.ts: the real
// `tenancy` schema is created (via this module's own migration file) and
// torn down within this suite (DROP SCHEMA ... CASCADE in both beforeAll and
// afterAll) so repeated local runs stay idempotent. `vitest.integration.config.ts`
// forces `fileParallelism: false` specifically because suites like this one
// reset their own schema defensively rather than assume prior state — see
// that config's own header comment. A fresh `crypto.randomUUID()` key is
// still used per test (rather than relying solely on the schema reset) so
// this suite never collides with leftover rows from another suite sharing
// the same compose/CI Postgres instance in between resets.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PgTenantProvisioner } from "./pg-tenant-provisioner.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0001_create_tenant.sql");

describe("PgTenantProvisioner — real Postgres", () => {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });

  beforeAll(async () => {
    await client.connect();

    // Defensive reset before applying — see header comment: this suite owns
    // tearing its own schema back down in afterAll, so a prior interrupted
    // run must not fail this one with "relation already exists".
    await client.query("DROP SCHEMA IF EXISTS tenancy CASCADE;");
    await client.query(readFileSync(MIGRATION_PATH, "utf8"));
  });

  afterAll(async () => {
    await client.query("DROP SCHEMA IF EXISTS tenancy CASCADE;");
    await client.end();
  });

  it("reports created: true only on the first call for a key, returning the same untouched row on later calls", async () => {
    const provisioner = new PgTenantProvisioner(client);
    const key = randomUUID();

    const first = await provisioner.provision({ key, name: "Original Name" });
    const second = await provisioner.provision({ key, name: "Retried Different Name" });

    expect(first.created).toBe(true);

    // The security-load-bearing observation: a pre-existing key is reported
    // as NOT created — this flag is what RegisterAccount enforces on to
    // reject claiming an established (possibly user-less) tenant.
    expect(second.created).toBe(false);

    // Idempotency: same row back, name/status never overwritten.
    expect(second.tenant.id).toBe(first.tenant.id);
    expect(second.tenant.key).toBe(first.tenant.key);
    expect(second.tenant.name).toBe("Original Name");
    expect(second.tenant.status).toBe(first.tenant.status);
  });

  describe("provisionSoleTenant", () => {
    // Real Pool: the advisory lock only works if every statement of one call
    // runs on the SAME checked-out connection.
    const pool = new Pool({
      host: process.env.POSTGRES_HOST ?? "localhost",
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
    });
    afterAll(async () => {
      await pool.end();
    });

    it("creates the tenant when there is none, adopts the only one untouched, and refuses several", async () => {
      const provisioner = new PgTenantProvisioner(pool, pool);
      await client.query("DELETE FROM tenancy.tenant");

      const created = await provisioner.provisionSoleTenant({ key: "first", name: "First" });
      expect(created).toMatchObject({ key: "first", name: "First", status: "active" });

      const adopted = await provisioner.provisionSoleTenant({ key: "other", name: "Other" });
      expect(adopted).toEqual(created);

      await client.query("INSERT INTO tenancy.tenant (key, name) VALUES ('second', 'Second')");
      await expect(provisioner.provisionSoleTenant({ key: "third", name: "Third" })).resolves.toBeNull();
      await client.query("DELETE FROM tenancy.tenant");
    });

    it("gives concurrent claimants with different keys one tenant and no orphan", async () => {
      const provisioner = new PgTenantProvisioner(pool, pool);
      await client.query("DELETE FROM tenancy.tenant");

      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => provisioner.provisionSoleTenant({ key: `k-${i}`, name: `N ${i}` })),
      );

      expect(new Set(results.map((r) => r?.id)).size).toBe(1);
      const { rows } = await client.query("SELECT count(*)::int AS n FROM tenancy.tenant");
      expect(rows[0].n).toBe(1);
      await client.query("DELETE FROM tenancy.tenant");
    });
  });
});
