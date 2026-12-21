// Real-Postgres proof for PgConventionRunStore (rule-testing rules 7 and 10; runs only via vitest.integration.config.ts,
// whose globalSetup refuses a non-test database). Applies this module's OWN migration verbatim. Section 1 runs as the
// pool's (owner/superuser) role: migration idempotency and store behaviour. Section 2 proves RLS through a disposable
// non-owner role, because owners and superusers bypass RLS whatever FORCE says.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { PgConventionRunStore } from "./pg-convention-run-store.js";
import type { PgPool, TenantPoolMap } from "./pg-pool.js";

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
const MIGRATION = ["0001_create_convention_run.sql", "0002_convention_run_generation_state.sql", "0003_create_convention_rule.sql"].map((f) => readFileSync(path.join(MIGRATIONS_DIR, f), "utf-8")).join("\n");
const ROLE = "conventions_rls_test_role";
const PG = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};
const resolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };

describe("conventions adapters/postgres - real Postgres", () => {
  const setup = new Client(PG);
  const pool = new Pool(PG);
  const make = () => new PgConventionRunStore({ pools: { default: pool as unknown as PgPool } as TenantPoolMap, tenantResolver: resolver });
  const A = randomUUID();
  const B = randomUUID();

  beforeAll(async () => {
    await setup.connect();
    await setup.query("DROP TABLE IF EXISTS convention_run, convention_rule CASCADE;");
    await setup.query(MIGRATION);
    await setup.query(`DROP ROLE IF EXISTS ${ROLE}; CREATE ROLE ${ROLE} NOLOGIN; GRANT SELECT, INSERT, UPDATE, DELETE ON convention_run TO ${ROLE};`);
  });

  afterAll(async () => {
    await pool.end();
    await setup.query("DROP TABLE IF EXISTS convention_run, convention_rule CASCADE;");
    await setup.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setup.end();
  });

  it("enables and forces row level security", async () => {
    const { rows } = await setup.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'convention_run'");
    expect(rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  });

  it("the migration is re-runnable after a clean drop", async () => {
    await setup.query("DROP TABLE IF EXISTS convention_run, convention_rule CASCADE;");
    await setup.query(MIGRATION);
    await setup.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON convention_run TO ${ROLE};`);
  });

  it("upserts a row, merges later patches, and clears a column set to null", async () => {
    const store = make();
    await store.upsert(A, { profileId: "conventions:r:b", repo: "r", branch: "b", status: "published", sensitivity: "internal", content: "doc", missingCycles: 1 });
    await store.upsert(A, { profileId: "conventions:r:b", repo: "r", branch: "b", content: null, outcome: "x" });
    expect(await store.get(A, "conventions:r:b")).toMatchObject({ status: "published", sensitivity: "internal", content: null, outcome: "x", missingCycles: 1, epoch: 0 });
  });

  it("round-trips the generation baseline (jsonb source hashes, generated_at) and clears it with null", async () => {
    const store = make();
    const hashes = { "package.json": "abc", "src/a.ts": "def" };
    await store.upsert(A, { profileId: "conventions:r:g", repo: "r", branch: "g", sourceHashes: hashes, generatedAt: "2026-12-18T12:00:00.000Z" });
    expect(await store.get(A, "conventions:r:g")).toMatchObject({ sourceHashes: hashes, generatedAt: "2026-12-18T12:00:00.000Z" });
    await store.upsert(A, { profileId: "conventions:r:g", repo: "r", branch: "g", sourceHashes: null });
    expect((await store.get(A, "conventions:r:g"))?.sourceHashes).toBeNull();
  });

  it("the missing-cycle counter is persisted: a new store instance (a restart) sees it", async () => {
    await make().upsert(A, { profileId: "conventions:r:c", repo: "r", branch: "c", missingCycles: 1 });
    expect((await make().get(A, "conventions:r:c"))?.missingCycles).toBe(1);
  });

  it("bumpEpoch creates a purged row when absent and increments atomically under concurrency", async () => {
    const store = make();
    const epochs = await Promise.all([1, 2, 3, 4].map(() => store.bumpEpoch(A, "conventions:r:d", "r", "d")));
    expect([...epochs].sort()).toEqual([1, 2, 3, 4]);
    expect(await store.get(A, "conventions:r:d")).toMatchObject({ status: "purged", epoch: 4 });
  });

  describe("claimLease (compare-and-set)", () => {
    const patch = (id: string, leaseExpiresAt: string) => ({ profileId: id, repo: "r", branch: "claim", outcome: "running", leaseExpiresAt, status: "running" as const });
    const NOW = "2026-12-18T12:00:00.000Z";
    const IN_2_MIN = "2026-12-18T12:02:00.000Z";

    it("with many concurrent claimants on a new row, exactly one wins", async () => {
      const wins = await Promise.all(Array.from({ length: 8 }, () => make().claimLease(A, patch("conventions:r:claim-new", IN_2_MIN), NOW)));
      expect(wins.filter(Boolean)).toHaveLength(1);
      expect(await make().get(A, "conventions:r:claim-new")).toMatchObject({ outcome: "running", leaseExpiresAt: IN_2_MIN });
    });

    it("with many concurrent claimants on an existing finished row, exactly one wins", async () => {
      await make().upsert(A, { profileId: "conventions:r:claim-old", repo: "r", branch: "claim", status: "published", outcome: "published", leaseExpiresAt: null });
      const wins = await Promise.all(Array.from({ length: 8 }, () => make().claimLease(A, patch("conventions:r:claim-old", IN_2_MIN), NOW)));
      expect(wins.filter(Boolean)).toHaveLength(1);
    });

    it("the loser leaves the winner's row untouched", async () => {
      const id = "conventions:r:claim-loser";
      expect(await make().claimLease(A, patch(id, IN_2_MIN), NOW)).toBe(true);
      expect(await make().claimLease(A, { ...patch(id, "2030-01-01T00:00:00.000Z"), outcome: "x", status: "failed" }, NOW)).toBe(false);
      expect(await make().get(A, id)).toMatchObject({ outcome: "running", status: "running", leaseExpiresAt: IN_2_MIN });
    });

    it("an expired lease can be taken over; one still being renewed by heartbeats cannot", async () => {
      const id = "conventions:r:claim-expiry";
      expect(await make().claimLease(A, patch(id, IN_2_MIN), NOW)).toBe(true);
      // a heartbeat (a plain upsert of the lease) pushes the expiry out
      await make().upsert(A, { profileId: id, repo: "r", branch: "claim", leaseExpiresAt: "2026-12-18T12:03:00.000Z", heartbeatAt: "2026-12-18T12:01:00.000Z" });
      expect(await make().claimLease(A, patch(id, "2026-12-18T12:06:00.000Z"), "2026-12-18T12:02:30.000Z")).toBe(false); // past the ORIGINAL lease, inside the renewed one
      expect(await make().claimLease(A, patch(id, "2026-12-18T12:06:00.000Z"), "2026-12-18T12:03:00.000Z")).toBe(true); // expiry is inclusive
      expect((await make().get(A, id))!.leaseExpiresAt).toBe("2026-12-18T12:06:00.000Z");
    });

    it("is tenant-scoped: another tenant's claim on the same profile id neither wins nor loses against it", async () => {
      const id = "conventions:r:claim-tenants";
      expect(await make().claimLease(A, patch(id, IN_2_MIN), NOW)).toBe(true);
      expect(await make().claimLease(B, patch(id, IN_2_MIN), NOW)).toBe(true);
      expect(await make().claimLease(A, patch(id, IN_2_MIN), NOW)).toBe(false);
    });
  });

  it("never returns another tenant's rows", async () => {
    await make().upsert(B, { profileId: "conventions:r:b", repo: "r", branch: "b", status: "published" });
    expect((await make().list(A)).every((r) => r.tenantId === A)).toBe(true);
    expect((await make().get(B, "conventions:r:b"))?.tenantId).toBe(B);
  });

  it("RLS: a non-owner role sees only its tenant's rows and cannot write another tenant's", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${ROLE}`);
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      const { rows } = await client.query<{ tenant_id: string }>("SELECT DISTINCT tenant_id FROM convention_run");
      expect(rows.map((r) => r.tenant_id)).toEqual([A]);
      await expect(client.query("INSERT INTO convention_run (tenant_id, profile_id, repo, branch) VALUES ($1, 'x', 'r', 'b')", [B])).rejects.toThrow(/row-level security/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("RLS: with no tenant set, a non-owner role sees nothing (fails closed)", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${ROLE}`);
      await expect(client.query("SELECT * FROM convention_run")).rejects.toThrow();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
