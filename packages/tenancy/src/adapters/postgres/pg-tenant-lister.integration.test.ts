// The one per-adapter integration suite for PgTenantLister (docs/rules/
// rule-testing.md rule 7 — real dependency only, connects to the actual
// compose Postgres container, never a mock; mirrors
// pg-tenant-provisioner.integration.test.ts's Client-from-env-vars/
// beforeAll/afterAll structure). Applies tenancy/'s OWN real migration file
// verbatim (not a hand-copied duplicate) so this suite proves the artifact
// that actually ships.
//
// `tenancy.tenant.created_at` defaults to `now()` and there is no public
// port for backdating it (TenantProvisioner always creates "now"), so this
// suite inserts rows directly via raw SQL with an explicit `created_at` —
// acceptable at this adapter-integration layer (it is proving the adapter's
// own SQL against the schema it owns, not exercising another module's
// public surface — contrast rule-testing rule 8, which is about E2E tests).
//
// Judgment call, same as pg-tenant-provisioner.integration.test.ts: the real
// `tenancy` schema is created (via this module's own migration file) and
// torn down within this suite (DROP SCHEMA ... CASCADE in both beforeAll and
// afterAll) so repeated local runs stay idempotent.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PgTenantLister } from "./pg-tenant-lister.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATHS = [
  path.join(CURRENT_DIR, "migrations/0001_create_tenant.sql"),
  path.join(CURRENT_DIR, "migrations/0002_add_tenant_created_at_index.sql"),
];

async function insertTenant(client: Client, createdAt: Date): Promise<string> {
  const key = randomUUID();
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO tenancy.tenant (key, name, created_at) VALUES ($1, $2, $3) RETURNING id`,
    [key, `Tenant ${key}`, createdAt],
  );
  const id = rows[0]?.id;
  if (!id) {
    throw new Error("test setup: insert did not return an id");
  }
  return id;
}

describe("PgTenantLister — real Postgres", () => {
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
    for (const migrationPath of MIGRATION_PATHS) {
      await client.query(readFileSync(migrationPath, "utf8"));
    }
  });

  afterAll(async () => {
    await client.query("DROP SCHEMA IF EXISTS tenancy CASCADE;");
    await client.end();
  });

  it("returns exactly the tenants created before the cutoff, with createdAt mapped to a real Date", async () => {
    const cutoff = new Date("2026-06-01T00:00:00.000Z");
    const before = new Date("2026-01-01T00:00:00.000Z");
    const atCutoff = cutoff;
    const after = new Date("2026-12-01T00:00:00.000Z");

    const beforeId = await insertTenant(client, before);
    await insertTenant(client, atCutoff);
    await insertTenant(client, after);

    const lister = new PgTenantLister(client);
    const results = await lister.listCreatedBefore(cutoff);

    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe(beforeId);
    expect(results[0]?.createdAt).toBeInstanceOf(Date);
    expect(results[0]?.createdAt.toISOString()).toBe(before.toISOString());
  });
});
