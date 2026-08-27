// The one per-adapter integration suite for PostgresDeploymentLicenseStore
// (docs/rules/rule-testing.md rule 7 — real dependency only, connects to
// the actual compose Postgres container, never a mock; mirrors
// pg-tenant-provisioner.integration.test.ts's Client-from-env-vars/
// beforeAll/afterAll structure). Applies licensing/'s OWN real migration
// file verbatim so this suite proves the artifact that actually ships.
//
// Proves what a faked PgClient (postgres-deployment-license-store.test.ts)
// cannot exercise: real singleton-row + UPSERT behavior (never a second
// row, no duplicate-key error on a second write), and that state survives
// across separate connections/pools (persistence isn't connection-local).
//
// Judgment call, same as pg-tenant-provisioner.integration.test.ts: the
// real `licensing` schema is created (via this module's own migration
// file) and torn down within this suite (DROP SCHEMA ... CASCADE in both
// beforeEach and afterAll) so repeated local runs and neighboring suites on
// the same shared compose/CI Postgres instance stay isolated —
// `vitest.integration.config.ts` forces `fileParallelism: false` for
// exactly this reason (see that config's own header comment).
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres
//
// Executed against a real Postgres (all four cases green) — see
// docs/plans/plan-deliver-licensing.md task #13; the earlier "written but
// never run in this sandbox" caveat this header carried no longer applies.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { PersistedDeploymentState } from "../../domain/deployment-license-store.js";
import { PostgresDeploymentLicenseStore } from "./postgres-deployment-license-store.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0001_create_deployment_state.sql");

const CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function sampleState(overrides: Partial<PersistedDeploymentState> = {}): PersistedDeploymentState {
  return {
    licenseToken: "token-abc",
    licenseId: "license-1",
    instanceId: "11111111-1111-1111-1111-111111111111",
    notValidSince: null,
    notValidReason: null,
    highestObservedAt: new Date("2026-08-01T00:00:00.000Z"),
    stateIntegrityTag: "tag-abc",
    lastPhoneHomeAt: new Date("2026-07-25T12:34:56.789Z"),
    lastPhoneHomeResult: "active",
    ...overrides,
  };
}

describe("PostgresDeploymentLicenseStore — real Postgres", () => {
  const client = new Client(CONNECTION);

  beforeAll(async () => {
    await client.connect();
  });

  beforeEach(async () => {
    // Defensive reset before each test — see header comment: this suite
    // owns tearing its own schema back down, so a prior interrupted run (or
    // a neighboring test in this same file) must not leak state.
    await client.query("DROP SCHEMA IF EXISTS licensing CASCADE;");
    await client.query(readFileSync(MIGRATION_PATH, "utf8"));
  });

  afterAll(async () => {
    await client.query("DROP SCHEMA IF EXISTS licensing CASCADE;");
    await client.end();
  });

  it("returns null from read() on a fresh table (first-ever boot)", async () => {
    const store = new PostgresDeploymentLicenseStore(client);

    await expect(store.read()).resolves.toBeNull();
  });

  it("round-trips every field, including exact millisecond Date equality, through write() then read()", async () => {
    const store = new PostgresDeploymentLicenseStore(client);
    const state = sampleState();

    await store.write(state);
    const read = await store.read();

    expect(read).not.toBeNull();
    expect(read?.licenseToken).toBe(state.licenseToken);
    expect(read?.licenseId).toBe(state.licenseId);
    expect(read?.instanceId).toBe(state.instanceId);
    expect(read?.notValidSince).toBeNull();
    expect(read?.notValidReason).toBeNull();
    expect(read?.stateIntegrityTag).toBe(state.stateIntegrityTag);
    expect(read?.lastPhoneHomeResult).toBe(state.lastPhoneHomeResult);
    expect(read?.highestObservedAt.getTime()).toBe(state.highestObservedAt.getTime());
    expect(read?.lastPhoneHomeAt?.getTime()).toBe(state.lastPhoneHomeAt?.getTime());
  });

  it("upserts on a second write() without creating a second row, reflecting the SECOND write's values", async () => {
    const store = new PostgresDeploymentLicenseStore(client);
    const first = sampleState({ licenseId: "license-1", lastPhoneHomeResult: "active" });
    const second = sampleState({
      licenseId: "license-2",
      lastPhoneHomeResult: "revoked",
      notValidSince: new Date("2026-08-02T00:00:00.000Z"),
      notValidReason: "revoked",
    });

    await store.write(first);
    await store.write(second);

    const countResult = await client.query<{ count: string }>(
      "SELECT count(*) FROM licensing.deployment_state",
    );
    expect(countResult.rows[0]?.count).toBe("1");

    const read = await store.read();
    expect(read?.licenseId).toBe("license-2");
    expect(read?.lastPhoneHomeResult).toBe("revoked");
    expect(read?.notValidReason).toBe("revoked");
    expect(read?.notValidSince?.toISOString()).toBe("2026-08-02T00:00:00.000Z");
  });

  it("persists state visibly to a fresh connection/pool, proving persistence isn't connection-local", async () => {
    const writerStore = new PostgresDeploymentLicenseStore(client);
    await writerStore.write(sampleState({ licenseId: "license-cross-connection" }));

    const secondPool = new Pool(CONNECTION);
    try {
      const readerStore = new PostgresDeploymentLicenseStore(secondPool);
      const read = await readerStore.read();

      expect(read?.licenseId).toBe("license-cross-connection");
    } finally {
      await secondPool.end();
    }
  });
});
