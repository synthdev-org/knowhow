// Unit test for PgWebhookContainerStore (rule-testing rule 4 — faked
// PgPool/PgPoolClient at the port boundary, never a real Postgres
// connection). The real-DB proof (CRUD + RLS actually blocking cross-tenant
// reads) lives in pg-webhook-container-store.integration.test.ts.

import { describe, expect, it } from "vitest";

import { ValidationError } from "../../domain/errors.js";
import type { CreateWebhookContainerInput, UpdateWebhookContainerInput } from "../../domain/webhook-container-admin.js";
import { PgWebhookContainerStore } from "./pg-webhook-container-store.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

const MAPPING = { sourceId: "data.id", content: "data.body" };

const CREATE_INPUT: CreateWebhookContainerInput = {
  tenantId: "tenant-1",
  name: "Zapier feed",
  fieldMapping: MAPPING,
  format: "markdown",
  scopes: ["general"],
  trustTier: 3,
  sensitivity: "internal",
};

function dbRow(overrides?: Record<string, unknown>) {
  return {
    tenant_id: "tenant-1",
    id: "container-1",
    name: "Zapier feed",
    field_mapping: MAPPING,
    format: "markdown",
    scopes: ["general"],
    trust_tier: 3,
    sensitivity: "internal",
    status: "active",
    signing_secret_ciphertext: null,
    signing_header_name: null,
    signing_tolerance_seconds: 300,
    full_sync_enabled: false,
    last_reconciliation_at: null,
    last_reconciliation_deleted_count: null,
    last_reconciliation_error: null,
    created_at: new Date("2026-08-05T00:00:00.000Z"),
    updated_at: new Date("2026-08-05T00:00:00.000Z"),
    ...overrides,
  };
}

function fakeClient(
  handler: (sql: string, params?: unknown[]) => { rows: unknown[] },
): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    calls,
    released: false,
    query: async <T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> => {
      calls.push({ sql, params });
      return handler(sql, params) as { rows: T[] };
    },
    release: () => {
      client.released = true;
    },
  };
  return client;
}

/** plan-webhook-completion.md Phase 4 — a fake client whose query throws a
 *  node-pg-shaped `23514` (check_violation) error against
 *  `full_sync_requires_signing` for any statement matching `throwOnSql`,
 *  otherwise delegating to `handler` — used to prove
 *  `PgWebhookContainerStore.insert()`/`.update()` catch this SPECIFIC
 *  Postgres error and remap it, rather than merely asserting the constraint
 *  exists at the SQL level (that's `pg-webhook-container-store.integration.test.ts`'s
 *  job — this is the unit-level proof of the remapping logic itself). */
function fakeClientThatThrowsCheckViolation(
  throwOnSql: string,
  handler: (sql: string, params?: unknown[]) => { rows: unknown[] },
): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    calls,
    released: false,
    query: async <T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> => {
      calls.push({ sql, params });
      if (sql.includes(throwOnSql)) {
        const error = new Error('new row for relation "webhook_container" violates check constraint "full_sync_requires_signing"') as Error & {
          code: string;
          constraint: string;
        };
        error.code = "23514";
        error.constraint = "full_sync_requires_signing";
        throw error;
      }
      return handler(sql, params) as { rows: T[] };
    },
    release: () => {
      client.released = true;
    },
  };
  return client;
}

function fakePool(client: PgPoolClient): PgPool {
  return { connect: async () => client };
}

describe("PgWebhookContainerStore.insert", () => {
  it("inserts under SET LOCAL app.tenant_id and returns the mapped row", async () => {
    const client = fakeClient((sql) => (sql.includes("INSERT INTO webhook_container") ? { rows: [dbRow()] } : { rows: [] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    const result = await store.insert(CREATE_INPUT);

    expect(result.id).toBe("container-1");
    expect(result.fieldMapping).toEqual(MAPPING);
    expect(result.scopes).toEqual(["general"]);
    expect(result.createdAt).toBe("2026-08-05T00:00:00.000Z");

    const insertCall = client.calls.find((c) => c.sql.includes("INSERT INTO webhook_container"));
    expect(insertCall?.params).toEqual(["tenant-1", "Zapier feed", JSON.stringify(MAPPING), "markdown", ["general"], 3, "internal", null, null, 300, false]);
    expect(client.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "INSERT", "COMMIT"]);
    expect(client.released).toBe(true);
  });

  it("rolls back and throws if the insert unexpectedly returns no row", async () => {
    const client = fakeClient(() => ({ rows: [] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    await expect(store.insert(CREATE_INPUT)).rejects.toThrow(/returned no row/);
    expect(client.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "INSERT", "ROLLBACK"]);
    expect(client.released).toBe(true);
  });

  // plan-webhook-completion.md Phase 4 — the 23514 (check_violation)
  // remapping, proven at the unit level against a faked client (the
  // real-Postgres proof lives in pg-webhook-container-store.integration.test.ts).
  it("catches a 23514 check_violation against full_sync_requires_signing and maps it to a ValidationError naming fullSyncEnabled", async () => {
    const client = fakeClientThatThrowsCheckViolation("INSERT INTO webhook_container", () => ({ rows: [dbRow()] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    try {
      await store.insert({ ...CREATE_INPUT, fullSyncEnabled: true });
      expect.fail("expected insert to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).field).toBe("fullSyncEnabled");
    }
    // Rolled back, connection released — same discipline as any other
    // insert failure.
    expect(client.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "INSERT", "ROLLBACK"]);
    expect(client.released).toBe(true);
  });
});

describe("PgWebhookContainerStore.update", () => {
  const updateInput: UpdateWebhookContainerInput = { ...CREATE_INPUT, id: "container-1", name: "Renamed" };

  it("returns the updated row on a hit", async () => {
    const client = fakeClient((sql) => (sql.includes("UPDATE webhook_container") ? { rows: [dbRow({ name: "Renamed" })] } : { rows: [] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    const result = await store.update(updateInput);

    expect(result?.name).toBe("Renamed");
  });

  it("returns null on a miss", async () => {
    const client = fakeClient(() => ({ rows: [] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    const result = await store.update(updateInput);

    expect(result).toBeNull();
  });

  // plan-webhook-completion.md Phase 4 — the same 23514 remapping, proven
  // for update() too (not just insert()).
  it("catches a 23514 check_violation against full_sync_requires_signing and maps it to a ValidationError naming fullSyncEnabled", async () => {
    const client = fakeClientThatThrowsCheckViolation("UPDATE webhook_container", () => ({ rows: [dbRow()] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    try {
      await store.update({ ...updateInput, fullSyncEnabled: true });
      expect.fail("expected update to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).field).toBe("fullSyncEnabled");
    }
    expect(client.released).toBe(true);
  });
});

describe("PgWebhookContainerStore.recordReconciliationCompleted", () => {
  it("writes the three reconciliation health columns for the given (tenantId, id)", async () => {
    const client = fakeClient(() => ({ rows: [] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    await store.recordReconciliationCompleted("tenant-1", "container-1", {
      at: "2026-08-12T00:00:00.000Z",
      deletedCount: 4,
      error: null,
    });

    const recordCall = client.calls.find((c) => c.sql.includes("last_reconciliation_at"));
    expect(recordCall?.params).toEqual(["tenant-1", "container-1", "2026-08-12T00:00:00.000Z", 4, null]);
  });

  it("silently no-ops for an unknown id (no row affected, no throw)", async () => {
    const client = fakeClient(() => ({ rows: [] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    await expect(
      store.recordReconciliationCompleted("tenant-1", "unknown-id", { at: "2026-08-12T00:00:00.000Z", deletedCount: 0, error: "boom" }),
    ).resolves.toBeUndefined();
  });
});

describe("PgWebhookContainerStore.disable", () => {
  it("returns true on a hit", async () => {
    const client = fakeClient((sql) => (sql.includes("UPDATE webhook_container") ? { rows: [{ id: "container-1" }] } : { rows: [] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    expect(await store.disable("tenant-1", "container-1")).toBe(true);
  });

  it("returns false on a miss", async () => {
    const client = fakeClient(() => ({ rows: [] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    expect(await store.disable("tenant-1", "missing")).toBe(false);
  });
});

describe("PgWebhookContainerStore.findById / listByTenant", () => {
  it("findById returns null on a miss", async () => {
    const client = fakeClient(() => ({ rows: [] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    expect(await store.findById("tenant-1", "missing")).toBeNull();
  });

  it("findById returns the mapped container on a hit", async () => {
    const client = fakeClient(() => ({ rows: [dbRow()] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    const result = await store.findById("tenant-1", "container-1");

    expect(result?.id).toBe("container-1");
    expect(result?.trustTier).toBe(3);
  });

  it("listByTenant maps every row", async () => {
    const client = fakeClient(() => ({ rows: [dbRow(), dbRow({ id: "container-2" })] }));
    const store = new PgWebhookContainerStore(fakePool(client));

    const results = await store.listByTenant("tenant-1");

    expect(results.map((r) => r.id)).toEqual(["container-1", "container-2"]);
  });
});
