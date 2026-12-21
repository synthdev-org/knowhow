// RetryConnectorSync's own integration proof (plan-deliver-connector-
// health.md WP5 — "this is the PRD's own highest-priority integration
// test"): a real PgSyncStateStore (real Postgres, real migrations, same
// harness as sync-state.integration.test.ts) plus a fake-clocked Connector
// double whose fetchChanges always throws a `transient` ConnectorError —
// proving `consecutiveFailures`/`quarantined` bookkeeping updates correctly
// end-to-end through the REAL `retry-policy.ts` backoff/quarantine logic
// (`decideOutcomeForError`'s `TRANSIENT_FAILURE_QUARANTINE_CEILING`), not
// only against a fake `SyncStateStore` (already covered at unit level by
// retry-connector-sync.test.ts). Rule-testing rule 7 — real dependency,
// business logic itself stays covered by the unit suite; this only proves
// the real adapter and the real retry-policy code interact correctly.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { StaticConnectorInstanceSource } from "../../domain/connector-instance-source.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import { fakeDocumentIngest, fixedClock, fixedRandomSource } from "../../app/test-support.js";
import { ConnectorError } from "../../domain/connector-error.js";
import { RetryConnectorSync } from "../../app/retry-connector-sync.js";
import { TRANSIENT_FAILURE_QUARANTINE_CEILING } from "../../domain/retry-policy.js";
import type { Connector, ConnectorDescriptor, FetchRequest } from "../../domain/spi.js";
import type { ConnectorInstanceConfig, ConnectorRegistry } from "../../app/types.js";
import { PgSyncStateStore } from "./pg-sync-state-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATHS = [
  "migrations/0001_create_connector_sync_state.sql",
  "migrations/0002_add_next_attempt_at.sql",
  "migrations/0003_add_consecutive_reschedules.sql",
  "migrations/0004_add_consecutive_error_runs.sql",
  "migrations/0010_connector_sync_state_run_counts.sql",
].map((relativePath) => path.join(CURRENT_DIR, relativePath));

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

const SOURCE = "confluence";
const DESCRIPTOR: ConnectorDescriptor = {
  source: SOURCE,
  supportsIncremental: true,
  supportsDeletionEvents: false,
  containerNoun: "space",
};

/** A `Connector` whose `fetchChanges` ALWAYS throws a `transient`
 *  `ConnectorError` — the fake-clocked double this test drives repeated
 *  `RetryConnectorSync` calls against to walk `consecutiveFailures` up to
 *  `TRANSIENT_FAILURE_QUARANTINE_CEILING` through the real retry-policy.ts
 *  dispatch. */
function alwaysTransientFailureConnector(): Connector {
  return {
    descriptor: DESCRIPTOR,
    fetchChanges: async (_req: FetchRequest) => {
      throw new ConnectorError("transient", "integration-test: simulated transient failure");
    },
    fetchAll: async () => {
      throw new Error("alwaysTransientFailureConnector: fetchAll must not be called by an incremental retry");
    },
  };
}

/** Polling-with-timeout (rule-testing rule 6's OTHER sanctioned technique,
 *  for integration/E2E — NOT used at unit level in this same change's
 *  retry-connector-sync.test.ts, which instead holds/settles its own
 *  deferred promise): `RetryConnectorSync.execute()` is fire-and-forget by
 *  design (Decision 3), so this test cannot `await` its background write
 *  directly — it polls the REAL store until the expected
 *  `consecutiveFailures` value is observed, bounded by a timeout so a
 *  genuine regression fails the test instead of hanging forever. */
async function waitForConsecutiveFailures(
  store: PgSyncStateStore,
  tenantId: string,
  connectorInstance: string,
  containerKey: string,
  expected: number,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await store.get(tenantId, connectorInstance, containerKey);
    if (state && state.consecutiveFailures >= expected) {
      return state;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `waitForConsecutiveFailures: timed out waiting for consecutiveFailures >= ${expected} (last seen: ${state?.consecutiveFailures ?? "no row"})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("RetryConnectorSync — real Postgres SyncStateStore + real retry-policy.ts", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    for (const migrationPath of MIGRATION_PATHS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.end();
    await pool.end();
  });

  it("walks consecutiveFailures up through repeated transient failures and quarantines exactly at TRANSIENT_FAILURE_QUARANTINE_CEILING — through the real retry-policy.ts dispatch", async () => {
    const tenantId = randomUUID();
    const connectorInstance = `acme-confluence-${randomUUID()}`;
    const containerKey = "ARCH";

    const store = new PgSyncStateStore(pools, fakeTenantResolver({ ok: true, dbTarget: null }));
    const instances: ConnectorInstanceConfig[] = [
      {
        connectorInstance,
        tenantId,
        source: SOURCE,
        defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        containers: [
          { containerKey, syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        ],
      },
    ];
    const connectorRegistry: ConnectorRegistry = new Map([[SOURCE, alwaysTransientFailureConnector()]]);

    const retryConnectorSync = new RetryConnectorSync({
      connectorRegistry,
      syncStateStore: store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver({ ok: true, dbTarget: null }),
      instanceSource: new StaticConnectorInstanceSource(instances),
      clock: fixedClock("2026-08-08T00:00:00.000Z"),
      randomSource: fixedRandomSource(),
    });

    // Sequential retries — each awaits the real row reaching the next
    // expected consecutiveFailures value before triggering the next one, so
    // the in-memory guard is never still holding the key when the next call
    // starts (a held guard would otherwise silently no-op the next retry
    // instead of running a fresh execution).
    for (let attempt = 1; attempt <= TRANSIENT_FAILURE_QUARANTINE_CEILING; attempt++) {
      const ack = await retryConnectorSync.execute(tenantId, connectorInstance, containerKey);
      expect(ack).toEqual({ status: "requested" });
      await waitForConsecutiveFailures(store, tenantId, connectorInstance, containerKey, attempt);
    }

    const finalState = await store.get(tenantId, connectorInstance, containerKey);
    expect(finalState?.consecutiveFailures).toBe(TRANSIENT_FAILURE_QUARANTINE_CEILING);
    // The real retry-policy.ts dispatch (decideOutcomeForError) forces
    // quarantine exactly once the ceiling is reached — proven here through
    // the real adapter, not only the pure function in isolation.
    expect(finalState?.quarantined).toBe(true);
    // Terminal — no scheduled retry once quarantined (the invariant
    // enforceQuarantineInvariant maintains on every real write).
    expect(finalState?.nextAttemptAt).toBeNull();
  });
});
