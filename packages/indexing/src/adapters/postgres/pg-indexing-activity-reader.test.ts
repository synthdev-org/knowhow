import { describe, expect, it } from "vitest";

import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgIndexingActivityReader } from "./pg-indexing-activity-reader.js";

describe("PgIndexingActivityReader", () => {
  it("binds tenant and the 24h/1h cutoffs from `now`, and parses the counts", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [{ last_hour: "3", last_24h: "10" }] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const reader = new PgIndexingActivityReader({ default: pool }, { resolve: async () => ({ ok: true, dbTarget: null }) });
    const now = new Date("2026-01-02T12:00:00Z");

    await expect(reader.countRecentChunks("t1", now)).resolves.toEqual({ chunksLastHour: 3, chunksLast24h: 10 });

    const q = calls.find((c) => /FROM chunks/.test(c.sql))!;
    expect(q.sql).toMatch(/created_at/);
    expect(q.params).toEqual(["t1", new Date("2026-01-01T12:00:00Z"), new Date("2026-01-02T11:00:00Z")]);
  });
});
