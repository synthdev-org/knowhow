// Unit test for PgWebhookTokenLister (rule-testing rule 4 — faked PgPool/
// PgPoolClient at the port boundary, never a real Postgres connection).
// Mirrors pg-api-key-lister.test.ts exactly.

import { describe, expect, it } from "vitest";

import { PgWebhookTokenLister } from "./pg-webhook-token-lister.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

interface Row {
  id: string;
  tenant_id: string;
  container_id: string;
  status: string;
  created_at: string | Date;
  last_used_at: string | Date | null;
}

function fakeClient(rows: Row[]): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    calls,
    released: false,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, tenant_id, container_id, status, created_at, last_used_at")) {
        return { rows: rows as never[] };
      }
      return { rows: [] as never[] };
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

describe("PgWebhookTokenLister.list", () => {
  it("selects a tenant's webhook tokens under SET LOCAL app.tenant_id and maps rows to summaries", async () => {
    const client = fakeClient([
      {
        id: "token-1",
        tenant_id: "t-1",
        container_id: "c-1",
        status: "active",
        created_at: new Date("2026-07-27T00:00:00.000Z"),
        last_used_at: null,
      },
    ]);
    const lister = new PgWebhookTokenLister(fakePool(client));

    const result = await lister.list({ tenantId: "t-1" });

    expect(result).toEqual([
      {
        id: "token-1",
        tenantId: "t-1",
        containerId: "c-1",
        status: "active",
        createdAt: "2026-07-27T00:00:00.000Z",
        lastUsedAt: null,
      },
    ]);

    // SET LOCAL app.tenant_id ran before the SELECT, on the same connection,
    // inside BEGIN/COMMIT.
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "SELECT", "COMMIT"]);
    expect(client.calls[1]?.params).toEqual(["t-1"]);
    expect(client.calls[2]?.params).toEqual(["t-1"]);

    expect(client.released).toBe(true);
  });

  it("normalizes string timestamps as well as Date instances", async () => {
    const client = fakeClient([
      {
        id: "token-1",
        tenant_id: "t-1",
        container_id: "c-1",
        status: "active",
        created_at: "2026-07-27T00:00:00.000Z",
        last_used_at: "2026-07-27T01:00:00.000Z",
      },
    ]);
    const lister = new PgWebhookTokenLister(fakePool(client));

    const result = await lister.list({ tenantId: "t-1" });

    expect(result[0]?.createdAt).toBe("2026-07-27T00:00:00.000Z");
    expect(result[0]?.lastUsedAt).toBe("2026-07-27T01:00:00.000Z");
  });

  it("returns an empty array when the tenant has no webhook tokens", async () => {
    const client = fakeClient([]);
    const lister = new PgWebhookTokenLister(fakePool(client));

    await expect(lister.list({ tenantId: "t-1" })).resolves.toEqual([]);
    expect(client.released).toBe(true);
  });

  it("rolls back and releases the connection if the query throws", async () => {
    const client = fakeClient([]);
    client.query = async (sql: string, params?: unknown[]) => {
      client.calls.push({ sql, params });
      if (sql.trim().startsWith("SELECT id, tenant_id")) {
        throw new Error("boom");
      }
      return { rows: [] as never[] };
    };
    const lister = new PgWebhookTokenLister(fakePool(client));

    await expect(lister.list({ tenantId: "t-1" })).rejects.toThrow(/boom/);

    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "SELECT", "ROLLBACK"]);
    expect(client.released).toBe(true);
  });
});
