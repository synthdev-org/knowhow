// Unit coverage for PgPushInboxStore's row-mapping and SQL-parameter wiring
// (rule-testing rule 1) — a fake PgPool/PgPoolClient stands in for Postgres,
// mirroring pg-sync-state-store.test.ts's exact convention for its sibling
// adapter. The real-DB proof (real inserted rows, real atomic-claim
// behavior, real RLS enforcement) lives in the integration suite
// (push-inbox.integration.test.ts).

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import { PARKED_NEXT_ATTEMPT_AT, type PushInboxRescheduleInput } from "../../domain/push-inbox-store.js";
import type { SyncEvent } from "../../domain/spi.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgPushInboxStore } from "./pg-push-inbox-store.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

function throwingTenantResolver(): TenantResolver {
  return {
    resolve: async () => {
      throw new Error("tenantResolver.resolve must never be called by listPendingContainerRefs");
    },
  };
}

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_TENANT_ID = "22222222-2222-2222-2222-222222222222";

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

/** A fake single-connection pool: every `query()` call (including the
 *  BEGIN/SET LOCAL/COMMIT wrapper `withTenantScopedConnection` issues) is
 *  recorded, and any call whose SQL does NOT set up/tear down the
 *  transaction gets the configured `rows` back — mirrors
 *  pg-sync-state-store.test.ts's `fakePoolReturning` shape, generalized
 *  since this adapter has more distinct statements. */
function fakePoolReturning(rows: unknown[] = []) {
  const queries: RecordedQuery[] = [];
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params: params ?? [] });
      const trimmed = sql.trim();
      if (isTransactionWrapperSql(trimmed)) {
        return { rows: [] };
      }
      return { rows: rows as never[] };
    },
    release: () => {},
  };
  const pool: PgPool = { connect: async () => client };
  return { pool, queries };
}

/** Matches BEGIN/COMMIT/ROLLBACK and `withTenantScopedConnection`'s own
 *  `SET_LOCAL_TENANT_ID_SQL` (`SELECT set_config('app.tenant_id', ...)`) —
 *  everything the transaction wrapper issues around the adapter's own
 *  statement, so `mainQuery` below can find that one real statement. */
function isTransactionWrapperSql(trimmedSql: string): boolean {
  return trimmedSql === "BEGIN" || trimmedSql === "COMMIT" || trimmedSql === "ROLLBACK" || trimmedSql.includes("set_config");
}

/** The one query in `queries` that isn't part of the transaction wrapper. */
function mainQuery(queries: RecordedQuery[]): RecordedQuery {
  const found = queries.find((q) => !isTransactionWrapperSql(q.sql.trim()));
  if (!found) throw new Error("no non-transaction query was recorded");
  return found;
}

const SAMPLE_EVENT: SyncEvent = { type: "delete", sourceId: "doc-1" };

interface FakePushInboxDbRow {
  tenant_id: string;
  id: string;
  source: string;
  container_ref: string;
  event: SyncEvent;
  attempts: number;
  next_attempt_at: string | Date;
  last_error: string | null;
  received_at: string | Date;
  scopes: string[] | null;
  visibility: "org" | "private" | null;
  owner_subject: string | null;
}

const FULL_ROW: FakePushInboxDbRow = {
  tenant_id: TENANT_ID,
  id: "row-1",
  source: "webhook",
  container_ref: "container-a",
  event: SAMPLE_EVENT,
  attempts: 0,
  next_attempt_at: "2026-07-01T00:00:00Z",
  last_error: null,
  received_at: "2026-07-01T00:00:00Z",
  scopes: null,
  visibility: null,
  owner_subject: null,
};

describe("PgPushInboxStore.enqueue", () => {
  it("passes tenantId, source, containerRef and the JSON-stringified event as positional params", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.enqueue({
      tenantId: TENANT_ID,
      source: "webhook",
      containerRef: "container-a",
      event: SAMPLE_EVENT,
    });

    const { sql, params } = mainQuery(queries);
    expect(sql).toContain("INSERT INTO connector_push_inbox");
    expect(params).toEqual([TENANT_ID, "webhook", "container-a", JSON.stringify(SAMPLE_EVENT), null, null, null, null, null, null, null]);
    expect(sql).toContain("visibility, owner_subject");
    expect(sql).toContain("$11");
  });

  it("passes the scopes array as the fifth param when given", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.enqueue({ tenantId: TENANT_ID, source: "agent-notes", containerRef: "agent-notes", event: SAMPLE_EVENT, scopes: ["note:_"] });

    expect(mainQuery(queries).params[4]).toEqual(["note:_"]);
  });

  it("passes visibility and owner_subject as the sixth and seventh params", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.enqueue({
      tenantId: TENANT_ID, source: "agent-notes", containerRef: "agent-notes", event: SAMPLE_EVENT,
      scopes: ["note:_"], visibility: "private", ownerSubject: "user:u1",
    });

    expect(mainQuery(queries).params.slice(5, 7)).toEqual(["private", "user:u1"]);
  });

  it("passes shared_by and shared_at as the eighth and ninth params", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.enqueue({
      tenantId: TENANT_ID, source: "agent-notes", containerRef: "agent-notes", event: SAMPLE_EVENT,
      scopes: ["note:_"], visibility: "org", ownerSubject: "user:u1", sharedBy: "user:u1", sharedAt: "2026-12-27T10:00:00.000Z",
    });

    expect(mainQuery(queries).params.slice(7, 9)).toEqual(["user:u1", "2026-12-27T10:00:00.000Z"]);
  });

  it("passes expires_at as the tenth param", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.enqueue({
      tenantId: TENANT_ID, source: "agent-notes", containerRef: "agent-notes", event: SAMPLE_EVENT,
      scopes: ["note:_"], visibility: "org", ownerSubject: "user:u1", expiresAt: "2027-01-01T00:00:00.000Z",
    });

    expect(mainQuery(queries).params[9]).toBe("2027-01-01T00:00:00.000Z");
  });

  it("propagates a tenant-resolution failure instead of inserting", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: false, reason: "not_found" }));

    await expect(
      store.enqueue({ tenantId: TENANT_ID, source: "webhook", containerRef: "container-a", event: SAMPLE_EVENT }),
    ).rejects.toThrow(/not_found/);
    expect(queries).toEqual([]);
  });
});

describe("PgPushInboxStore.claimDue", () => {
  it("maps a claimed row to a PushInboxRow with camelCase fields", async () => {
    const { pool } = fakePoolReturning([FULL_ROW]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const rows = await store.claimDue(TENANT_ID, "container-a", new Date("2026-07-01T00:00:00Z"));

    expect(rows).toEqual([
      {
        tenantId: TENANT_ID,
        id: "row-1",
        source: "webhook",
        containerRef: "container-a",
        event: SAMPLE_EVENT,
        attempts: 0,
        nextAttemptAt: "2026-07-01T00:00:00Z",
        lastError: null,
        receivedAt: "2026-07-01T00:00:00Z",
        scopes: null,
        visibility: null,
        ownerSubject: null,
      },
    ]);
  });

  it("returns an empty array (not an error) when nothing is due", async () => {
    const { pool } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const rows = await store.claimDue(TENANT_ID, "container-a", new Date("2026-07-01T00:00:00Z"));

    expect(rows).toEqual([]);
  });

  it("converts Date-typed timestamp columns to ISO strings (node-pg's default timestamptz shape)", async () => {
    const row: FakePushInboxDbRow = {
      ...FULL_ROW,
      next_attempt_at: new Date("2026-07-01T00:05:00Z"),
      received_at: new Date("2026-07-01T00:00:00Z"),
    };
    const { pool } = fakePoolReturning([row]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const rows = await store.claimDue(TENANT_ID, "container-a", new Date("2026-07-01T00:00:00Z"));

    expect(rows[0]?.nextAttemptAt).toBe("2026-07-01T00:05:00.000Z");
    expect(rows[0]?.receivedAt).toBe("2026-07-01T00:00:00.000Z");
  });

  it("passes asOf and asOf+CLAIM_LEASE_MS as ISO strings, alongside tenantId and containerRef, in that order", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));
    const asOf = new Date("2026-07-01T00:00:00Z");

    await store.claimDue(TENANT_ID, "container-a", asOf);

    const { sql, params } = mainQuery(queries);
    expect(sql).toContain("UPDATE connector_push_inbox");
    expect(sql).toContain("next_attempt_at <= $3");
    expect(params).toEqual([
      TENANT_ID,
      "container-a",
      "2026-07-01T00:00:00.000Z",
      "2026-07-01T00:05:00.000Z", // asOf + CLAIM_LEASE_MS (5 minutes)
    ]);
  });

  it("preserves the order of multiple claimed rows exactly as returned", async () => {
    const secondRow: FakePushInboxDbRow = { ...FULL_ROW, id: "row-2", container_ref: "container-a" };
    const { pool } = fakePoolReturning([FULL_ROW, secondRow]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const rows = await store.claimDue(TENANT_ID, "container-a", new Date("2026-07-01T00:00:00Z"));

    expect(rows.map((r) => r.id)).toEqual(["row-1", "row-2"]);
  });
});

describe("PgPushInboxStore.reschedule", () => {
  it("passes tenantId, id, attempts, nextAttemptAt and lastError as positional params, in that order", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const input: PushInboxRescheduleInput = {
      tenantId: TENANT_ID,
      id: "row-1",
      attempts: 3,
      nextAttemptAt: "2026-07-01T00:10:00Z",
      lastError: "boom",
    };

    await store.reschedule(input);

    const { sql, params } = mainQuery(queries);
    expect(sql).toContain("UPDATE connector_push_inbox");
    expect(sql).toContain("SET attempts = $3, next_attempt_at = $4, last_error = $5");
    expect(params).toEqual([TENANT_ID, "row-1", 3, "2026-07-01T00:10:00Z", "boom"]);
  });

  it("passes PARKED_NEXT_ATTEMPT_AT through unchanged when the caller parks the row", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.reschedule({
      tenantId: TENANT_ID,
      id: "row-1",
      attempts: 10,
      nextAttemptAt: PARKED_NEXT_ATTEMPT_AT,
      lastError: "permanent failure",
    });

    const { params } = mainQuery(queries);
    expect(params[3]).toBe(PARKED_NEXT_ATTEMPT_AT);
  });
});

describe("PgPushInboxStore.delete", () => {
  it("passes tenantId and id as positional params", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.delete(TENANT_ID, "row-1");

    const { sql, params } = mainQuery(queries);
    expect(sql).toContain("DELETE FROM connector_push_inbox");
    expect(params).toEqual([TENANT_ID, "row-1"]);
  });
});

describe("PgPushInboxStore.listPendingContainerRefs", () => {
  it("maps every returned row to a PendingContainerRef", async () => {
    const rows = [
      { tenant_id: TENANT_ID, container_ref: "container-a" },
      { tenant_id: OTHER_TENANT_ID, container_ref: "container-b" },
    ];
    const { pool } = fakePoolReturning(rows);
    const store = new PgPushInboxStore({ default: pool }, throwingTenantResolver());

    const refs = await store.listPendingContainerRefs();

    expect(refs).toEqual([
      { tenantId: TENANT_ID, containerRef: "container-a" },
      { tenantId: OTHER_TENANT_ID, containerRef: "container-b" },
    ]);
  });

  it("never calls the tenant resolver — it runs an unscoped, cross-tenant query by design", async () => {
    const { pool } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, throwingTenantResolver());

    // Would throw if listPendingContainerRefs called tenantResolver.resolve().
    await expect(store.listPendingContainerRefs()).resolves.toEqual([]);
  });

  it("throws when no pool is registered for db_target \"default\"", async () => {
    const store = new PgPushInboxStore({} as never, throwingTenantResolver());

    await expect(store.listPendingContainerRefs()).rejects.toThrow(/no connection pool registered/);
  });
});

describe("PgPushInboxStore.countParked", () => {
  it("returns the row's count when a row is found", async () => {
    const { pool } = fakePoolReturning([{ count: 4 }]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const count = await store.countParked(TENANT_ID, "container-a");

    expect(count).toBe(4);
  });

  it("returns 0 (not an error) when no row is found", async () => {
    const { pool } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const count = await store.countParked(TENANT_ID, "container-a");

    expect(count).toBe(0);
  });

  it("passes tenantId, containerRef and PARKED_NEXT_ATTEMPT_AT as positional params", async () => {
    const { pool, queries } = fakePoolReturning([{ count: 0 }]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.countParked(TENANT_ID, "container-a");

    const { sql, params } = mainQuery(queries);
    expect(sql).not.toContain("GROUP BY");
    expect(params).toEqual([TENANT_ID, "container-a", PARKED_NEXT_ATTEMPT_AT]);
  });
});

describe("PgPushInboxStore.countParkedByTenant", () => {
  it("builds a map keyed by containerRef from every returned row", async () => {
    const rows = [
      { container_ref: "container-a", count: 2 },
      { container_ref: "container-b", count: 5 },
    ];
    const { pool } = fakePoolReturning(rows);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const counts = await store.countParkedByTenant(TENANT_ID);

    expect(counts.get("container-a")).toBe(2);
    expect(counts.get("container-b")).toBe(5);
    expect(counts.size).toBe(2);
  });

  it("returns an empty map for a tenant with nothing parked", async () => {
    const { pool } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const counts = await store.countParkedByTenant(TENANT_ID);

    expect(counts.size).toBe(0);
  });

  it("passes tenantId and PARKED_NEXT_ATTEMPT_AT as positional params", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.countParkedByTenant(TENANT_ID);

    const { sql, params } = mainQuery(queries);
    expect(sql).toContain("GROUP BY container_ref");
    expect(params).toEqual([TENANT_ID, PARKED_NEXT_ATTEMPT_AT]);
  });
});

describe("PgPushInboxStore.unparkContainer", () => {
  it("returns the number of rows actually reset", async () => {
    const { pool } = fakePoolReturning([{ id: "row-1" }, { id: "row-2" }]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const resetCount = await store.unparkContainer(TENANT_ID, "container-a", new Date("2026-07-01T00:00:00Z"));

    expect(resetCount).toBe(2);
  });

  it("returns 0 (a safe no-op) when nothing was parked", async () => {
    const { pool } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const resetCount = await store.unparkContainer(TENANT_ID, "container-a", new Date("2026-07-01T00:00:00Z"));

    expect(resetCount).toBe(0);
  });

  it("passes tenantId, containerRef, PARKED_NEXT_ATTEMPT_AT and asOf (as an ISO string) as positional params", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));
    const asOf = new Date("2026-07-01T00:00:00Z");

    await store.unparkContainer(TENANT_ID, "container-a", asOf);

    const { sql, params } = mainQuery(queries);
    expect(sql).toContain("SET attempts = 0, next_attempt_at = $4");
    expect(params).toEqual([TENANT_ID, "container-a", PARKED_NEXT_ATTEMPT_AT, "2026-07-01T00:00:00.000Z"]);
  });

  it("resets attempts to 0, not merely next_attempt_at — the SQL always sets attempts = 0", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const store = new PgPushInboxStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.unparkContainer(TENANT_ID, "container-a", new Date("2026-07-01T00:00:00Z"));

    const { sql } = mainQuery(queries);
    expect(sql).toMatch(/SET attempts = 0/);
  });
});

describe("PgPushInboxStore sourced-push methods (SQL wiring)", () => {
  const resolver = () => fakeTenantResolver({ ok: true, dbTarget: null });

  it("claimDue without options uses the uncapped statement, with a limit the FOR UPDATE SKIP LOCKED one", async () => {
    const uncapped = fakePoolReturning([FULL_ROW]);
    await new PgPushInboxStore({ default: uncapped.pool }, resolver()).claimDue(TENANT_ID, "c", new Date(0));
    const capped = fakePoolReturning([{ ...FULL_ROW, scopes: ["note:_"] }]);
    const rows = await new PgPushInboxStore({ default: capped.pool }, resolver()).claimDue(TENANT_ID, "c", new Date(0), { limit: 20 });

    expect(mainQuery(uncapped.queries).sql).not.toContain("SKIP LOCKED");
    expect(mainQuery(uncapped.queries).params).toHaveLength(4);
    expect(mainQuery(capped.queries).sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(mainQuery(capped.queries).params[4]).toBe(20);
    expect(rows[0]!.scopes).toEqual(["note:_"]);
  });

  it("maps visibility and owner_subject columns onto the row", async () => {
    const { pool, queries } = fakePoolReturning([{ ...FULL_ROW, visibility: "private", owner_subject: "user:u1" }]);
    const [row] = await new PgPushInboxStore({ default: pool }, resolver()).claimDue(TENANT_ID, "c", new Date(0));
    expect(row).toMatchObject({ visibility: "private", ownerSubject: "user:u1" });
    expect(mainQuery(queries).sql).toContain("visibility, owner_subject");
  });

  it("maps a NULL scopes column to null", async () => {
    const { pool } = fakePoolReturning([FULL_ROW]);
    const [row] = await new PgPushInboxStore({ default: pool }, resolver()).claimDue(TENANT_ID, "c", new Date(0));
    expect(row!.scopes).toBeNull();
  });

  it("purgeParked runs unscoped (no tenant resolution) with the source, sentinel and cutoff", async () => {
    const { pool, queries } = fakePoolReturning([{ id: "a" }, { id: "b" }]);
    const store = new PgPushInboxStore({ default: pool }, throwingTenantResolver());

    const removed = await store.purgeParked("agent-notes", new Date("2026-01-01T00:00:00Z"));

    expect(removed).toBe(2);
    expect(queries[0]!.params).toEqual(["agent-notes", PARKED_NEXT_ATTEMPT_AT, "2026-01-01T00:00:00.000Z"]);
  });

  it("findNewestForDocument reports parked from the sentinel and null when no row", async () => {
    const parked = fakePoolReturning([{ next_attempt_at: new Date(PARKED_NEXT_ATTEMPT_AT), last_error: "scopes_rejected" }]);
    const none = fakePoolReturning([]);

    expect(await new PgPushInboxStore({ default: parked.pool }, resolver()).findNewestForDocument(TENANT_ID, "c", "s", "d")).toEqual({
      parked: true,
      lastError: "scopes_rejected",
    });
    expect(await new PgPushInboxStore({ default: none.pool }, resolver()).findNewestForDocument(TENANT_ID, "c", "s", "d")).toBeNull();
  });

  it("summarizeBySource passes the source id prefix as a bound parameter, or null when absent", async () => {
    const withPrefix = fakePoolReturning([{ pending: 1, oldest_received_at: null }]);
    await new PgPushInboxStore({ default: withPrefix.pool }, resolver()).summarizeBySource(TENANT_ID, "s", "author/");
    expect(withPrefix.queries.find((q) => q.params.includes("author/"))?.params.at(-1)).toBe("author/");
    const without = fakePoolReturning([{ pending: 0, oldest_received_at: null }]);
    await new PgPushInboxStore({ default: without.pool }, resolver()).summarizeBySource(TENANT_ID, "s");
    expect(without.queries.find((q) => q.sql.includes("connector_push_inbox"))?.params.at(-1)).toBeNull();
  });

  it("summarizeBySource maps count and oldest to ISO, and an empty source to zero/null", async () => {
    const some = fakePoolReturning([{ pending: 3, oldest_received_at: new Date("2026-01-01T00:00:00Z") }]);
    const none = fakePoolReturning([{ pending: 0, oldest_received_at: null }]);

    expect(await new PgPushInboxStore({ default: some.pool }, resolver()).summarizeBySource(TENANT_ID, "s")).toEqual({
      pending: 3,
      oldestReceivedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(await new PgPushInboxStore({ default: none.pool }, resolver()).summarizeBySource(TENANT_ID, "s")).toEqual({
      pending: 0,
      oldestReceivedAt: null,
    });
  });
});
