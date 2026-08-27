// Unit coverage for PgConfluenceExportPageMapStore's own SQL-shape branches
// (rule-testing rule 1/9), against a fake `PgConnection` — mirrors
// pg-confluence-export-config-store.test.ts's identical fake-pool
// convention. Real-Postgres RLS coverage is
// pg-confluence-export-page-map-store.integration.test.ts's job instead
// (rule-testing rule 7).

import { describe, expect, it, vi } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import type { Clock } from "../../domain/confluence-export-config.js";
import { PgConfluenceExportPageMapStore, TENANT_RESOLUTION_CACHE_TTL_MS } from "./pg-confluence-export-page-map-store.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const WIKI_PAGE_ID = "22222222-2222-2222-2222-222222222222";

const alwaysOkResolver: TenantResolver = {
  resolve: async () => ({ ok: true, dbTarget: null }),
};

function isTransactionBookkeeping(sql: string): boolean {
  const trimmed = sql.trim();
  return /^BEGIN$/i.test(trimmed) || /^COMMIT$/i.test(trimmed) || /^ROLLBACK$/i.test(trimmed) || /^SELECT set_config\(/i.test(trimmed);
}

function fakePool(handler: (sql: string, params: unknown[] | undefined) => { rows: unknown[] }): PgPool {
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      if (isTransactionBookkeeping(sql)) {
        return { rows: [] as never[] };
      }
      return handler(sql, params) as { rows: never[] };
    },
    release: () => {},
  };
  return { connect: async () => client };
}

function makeStore(handler: (sql: string, params: unknown[] | undefined) => { rows: unknown[] }): PgConfluenceExportPageMapStore {
  return new PgConfluenceExportPageMapStore({ default: fakePool(handler) }, alwaysOkResolver);
}

function fakeClock(startMs: number): Clock & { advance(ms: number): void } {
  let now = startMs;
  return {
    now: () => new Date(now),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function row(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    tenant_id: TENANT_ID,
    wiki_page_id: WIKI_PAGE_ID,
    confluence_page_id: "cf-1",
    confluence_version: 1,
    last_synced_at: "2026-08-12T00:00:00.000Z",
    ...overrides,
  };
}

describe("PgConfluenceExportPageMapStore.get", () => {
  it("returns null when no row matches (tenantId, wikiPageId)", async () => {
    const store = makeStore((sql) => {
      if (/^SELECT [\s\S]* FROM wiki\.confluence_export_page_map/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    expect(await store.get(TENANT_ID, WIKI_PAGE_ID)).toBeNull();
  });

  it("maps a matching row to a ConfluenceExportPageMapRecord", async () => {
    const store = makeStore((sql) => {
      if (/^SELECT [\s\S]* FROM wiki\.confluence_export_page_map/.test(sql.trim())) {
        return { rows: [row()] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    const found = await store.get(TENANT_ID, WIKI_PAGE_ID);
    expect(found).toEqual({
      tenantId: TENANT_ID,
      wikiPageId: WIKI_PAGE_ID,
      confluencePageId: "cf-1",
      confluenceVersion: 1,
      lastSyncedAt: "2026-08-12T00:00:00.000Z",
    });
  });
});

describe("PgConfluenceExportPageMapStore.upsert", () => {
  it("issues an INSERT ... ON CONFLICT ... DO UPDATE and returns the resulting row", async () => {
    let capturedSql = "";
    let capturedParams: unknown[] | undefined;
    const store = makeStore((sql, params) => {
      if (/^INSERT INTO wiki\.confluence_export_page_map/.test(sql.trim())) {
        capturedSql = sql;
        capturedParams = params;
        return { rows: [row({ confluence_version: 2 })] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    const result = await store.upsert({ tenantId: TENANT_ID, wikiPageId: WIKI_PAGE_ID, confluencePageId: "cf-1", confluenceVersion: 2 });

    expect(capturedSql).toContain("ON CONFLICT (tenant_id, wiki_page_id)");
    expect(capturedSql).toContain("DO UPDATE");
    expect(capturedParams).toEqual([TENANT_ID, WIKI_PAGE_ID, "cf-1", 2]);
    expect(result.confluenceVersion).toBe(2);
  });

  it("throws if the upsert somehow returns no row", async () => {
    const store = makeStore((sql) => {
      if (/^INSERT INTO wiki\.confluence_export_page_map/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(store.upsert({ tenantId: TENANT_ID, wikiPageId: WIKI_PAGE_ID, confluencePageId: "cf-1", confluenceVersion: 1 })).rejects.toThrow(
      "wiki.confluence_export_page_map upsert returned no row",
    );
  });
});

describe("PgConfluenceExportPageMapStore.deleteAllForTenant", () => {
  it("issues a DELETE scoped to tenant_id", async () => {
    let capturedSql = "";
    let capturedParams: unknown[] | undefined;
    const store = makeStore((sql, params) => {
      if (/^DELETE FROM wiki\.confluence_export_page_map/.test(sql.trim())) {
        capturedSql = sql;
        capturedParams = params;
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await store.deleteAllForTenant(TENANT_ID);

    expect(capturedSql).toContain("WHERE tenant_id = $1");
    expect(capturedParams).toEqual([TENANT_ID]);
  });
});

describe("PgConfluenceExportPageMapStore — tenant resolution caching", () => {
  const okRow = row();

  function okPool(): PgPool {
    return fakePool(() => ({ rows: [okRow] }));
  }

  it("resolves the tenant only once across repeated .get/.upsert calls for the SAME tenant within the cache TTL", async () => {
    const resolve = vi.fn(async () => ({ ok: true as const, dbTarget: null }));
    const clock = fakeClock(0);
    const store = new PgConfluenceExportPageMapStore({ default: okPool() }, { resolve }, clock);

    await store.get(TENANT_ID, WIKI_PAGE_ID);
    await store.upsert({ tenantId: TENANT_ID, wikiPageId: WIKI_PAGE_ID, confluencePageId: "cf-1", confluenceVersion: 1 });
    clock.advance(TENANT_RESOLUTION_CACHE_TTL_MS - 1);
    await store.get(TENANT_ID, WIKI_PAGE_ID);

    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("re-resolves once the cache TTL has elapsed", async () => {
    const resolve = vi.fn(async () => ({ ok: true as const, dbTarget: null }));
    const clock = fakeClock(0);
    const store = new PgConfluenceExportPageMapStore({ default: okPool() }, { resolve }, clock);

    await store.get(TENANT_ID, WIKI_PAGE_ID);
    clock.advance(TENANT_RESOLUTION_CACHE_TTL_MS);
    await store.get(TENANT_ID, WIKI_PAGE_ID);

    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("caches an unsuccessful resolution too, rather than re-hitting Postgres every call for a suspended tenant", async () => {
    const resolve = vi.fn(async () => ({ ok: false as const, reason: "suspended" as const }));
    const clock = fakeClock(0);
    const store = new PgConfluenceExportPageMapStore({ default: okPool() }, { resolve }, clock);

    await expect(store.get(TENANT_ID, WIKI_PAGE_ID)).rejects.toThrow('tenant "11111111-1111-1111-1111-111111111111" is suspended');
    await expect(store.get(TENANT_ID, WIKI_PAGE_ID)).rejects.toThrow('tenant "11111111-1111-1111-1111-111111111111" is suspended');

    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("resolves each distinct tenantId independently, never sharing one tenant's cache entry with another", async () => {
    const resolve = vi.fn(async () => ({ ok: true as const, dbTarget: null }));
    const clock = fakeClock(0);
    const store = new PgConfluenceExportPageMapStore({ default: okPool() }, { resolve }, clock);
    const otherTenantId = "33333333-3333-3333-3333-333333333333";

    await store.get(TENANT_ID, WIKI_PAGE_ID);
    await store.get(otherTenantId, WIKI_PAGE_ID);

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenNthCalledWith(1, TENANT_ID);
    expect(resolve).toHaveBeenNthCalledWith(2, otherTenantId);
  });
});
