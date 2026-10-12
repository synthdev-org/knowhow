// Regression lock: received_at is microsecond-precision in Postgres but reaches
// callers as a millisecond ISO string, so every received_at-guarded statement
// must compare via date_trunc('milliseconds', ...) or the guard never matches
// (quarantine/reschedule/delete silently no-op). Real-DB proof lives in
// connector-manifest-reconciliation-store.integration.test.ts.

import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgManifestReconciliationStore } from "./pg-manifest-reconciliation-store.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const RECEIVED_AT = "2026-07-01T00:00:00.123Z";

function setup() {
  const sqls: string[] = [];
  const client: PgPoolClient = {
    query: async (sql: string) => {
      sqls.push(sql);
      return { rows: [] };
    },
    release: () => {},
  };
  const pool: PgPool = { connect: async () => client };
  const resolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
  const store = new PgManifestReconciliationStore({ default: pool }, resolver);
  return { store, sqls };
}

describe("PgManifestReconciliationStore received_at guard", () => {
  it.each([
    ["reschedule", (s: PgManifestReconciliationStore) =>
      s.reschedule({ tenantId: TENANT_ID, id: "r", attempts: 1, nextAttemptAt: RECEIVED_AT, lastError: "e", deletedCount: 0, receivedAt: RECEIVED_AT })],
    ["delete", (s: PgManifestReconciliationStore) => s.delete(TENANT_ID, "r", RECEIVED_AT)],
    ["discard", (s: PgManifestReconciliationStore) => s.discard(TENANT_ID, "r", RECEIVED_AT)],
    ["quarantine", (s: PgManifestReconciliationStore) => s.quarantine(TENANT_ID, "r", null, RECEIVED_AT)],
  ])("%s compares received_at at millisecond precision", async (_name, run) => {
    const { store, sqls } = setup();
    await run(store);
    const main = sqls.find((s) => s.includes("received_at"));
    expect(main).toContain("date_trunc('milliseconds', received_at)");
    expect(main).not.toMatch(/AND received_at =/);
  });
});
