// Scripted-pool unit tests (rule-testing rule 4): tenant resolution gates every call, SQL always carries the tenant,
// the upsert only ever names whitelisted columns, rows map to plain DTOs. Real constraints and RLS are the integration test's job.
import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import type { PgPool, TenantPoolMap } from "./pg-pool.js";
import { PgConventionRunStore } from "./pg-convention-run-store.js";

function scriptedPool(handler: (sql: string, params: unknown[] | undefined) => { rows: unknown[] }) {
  const calls: { sql: string; params: unknown[] | undefined }[] = [];
  const pool: PgPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.startsWith("SELECT set_config")) return { rows: [] };
        return handler(sql, params) as never;
      },
      release: () => {},
    }),
  };
  return { pool, calls };
}

const resolver: TenantResolver = { resolve: async (id) => (id === "gone" ? { ok: false, reason: "suspended" } : { ok: true, dbTarget: null }) };
const storeOver = (pool: PgPool) => new PgConventionRunStore({ pools: { default: pool } as TenantPoolMap, tenantResolver: resolver });

const row = (over: Record<string, unknown> = {}) => ({
  tenant_id: "t-1", profile_id: "conventions:r:b", repo: "r", branch: "b", status: "published", content_fingerprint: "f", sensitivity: "internal",
  sensitivity_fingerprint: "s", title: "t", content: "c", published_at: new Date("2026-01-01T00:00:00Z"), missing_cycles: 1, empty_listing_cycles: 0,
  epoch: "3", source_hashes: null, generated_at: null, lease_expires_at: null, heartbeat_at: null, started_at: null, finished_at: null, tokens_estimated: "42", outcome: "published",
  last_checked_at: null, updated_at: "2026-01-02T00:00:00Z", ...over,
});

describe("PgConventionRunStore", () => {
  it("refuses an unusable tenant before touching a pool", async () => {
    const { pool, calls } = scriptedPool(() => ({ rows: [] }));
    await expect(storeOver(pool).get("gone", "x")).rejects.toThrow(/suspended/);
    expect(calls).toEqual([]);
  });

  it("sets the tenant for the transaction and filters the read by it", async () => {
    const { pool, calls } = scriptedPool(() => ({ rows: [row()] }));
    const record = await storeOver(pool).get("t-1", "conventions:r:b");
    expect(calls[1]).toEqual({ sql: "SELECT set_config('app.tenant_id', $1, true)", params: ["t-1"] });
    expect(calls[2]!.params).toEqual(["t-1", "conventions:r:b"]);
    expect(calls[2]!.sql).toContain("tenant_id = $1");
    expect(record).toMatchObject({ epoch: 3, tokensEstimated: 42, publishedAt: "2026-01-01T00:00:00.000Z", missingCycles: 1, sensitivity: "internal" });
  });

  it("returns null for an absent row", async () => {
    const { pool } = scriptedPool(() => ({ rows: [] }));
    expect(await storeOver(pool).get("t-1", "x")).toBeNull();
  });

  it("upserts only the patched columns, clears a column set to null and leaves undefined ones alone", async () => {
    const { pool, calls } = scriptedPool(() => ({ rows: [] }));
    await storeOver(pool).upsert("t-1", { profileId: "p", repo: "r", branch: "b", status: "unpublished", content: null, title: undefined });
    const write = calls.find((c) => c.sql.startsWith("INSERT"))!;
    expect(write.sql).toContain("(tenant_id, profile_id, repo, branch, status, content)");
    expect(write.sql).toContain("content = EXCLUDED.content");
    expect(write.sql).not.toContain("title");
    expect(write.params).toEqual(["t-1", "p", "r", "b", "unpublished", null]);
  });

  it("never lets a patch key become a column name", async () => {
    const { pool, calls } = scriptedPool(() => ({ rows: [] }));
    await storeOver(pool).upsert("t-1", { profileId: "p", repo: "r", branch: "b", ["status; DROP TABLE x"]: "y" } as never);
    expect(calls.find((c) => c.sql.startsWith("INSERT"))!.sql).not.toContain("DROP");
  });

  it("bumps the epoch atomically and returns it", async () => {
    const { pool, calls } = scriptedPool(() => ({ rows: [{ epoch: "2" }] }));
    expect(await storeOver(pool).bumpEpoch("t-1", "p", "r", "b")).toBe(2);
    expect(calls.find((c) => c.sql.includes("epoch = convention_run.epoch + 1"))).toBeDefined();
  });
});
