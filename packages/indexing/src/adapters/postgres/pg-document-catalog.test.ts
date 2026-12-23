// Unit coverage for PgDocumentCatalog (rule-testing rule 1): fake pool, as pg-reconciliation-source.test.ts does.
// Real index use and keyset behaviour are proven in pg-document-catalog.integration.test.ts.

import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { likePrefix, MalformedDocumentCatalogCursorError, PgDocumentCatalog } from "./pg-document-catalog.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const resolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };

function make(responder: (sql: string, params?: unknown[]) => unknown[]) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: responder(sql, params) } as never;
    },
    release: () => {},
  };
  const pool: PgPool = { connect: async () => client };
  return { catalog: new PgDocumentCatalog({ default: pool }, resolver), calls };
}

const row = (n: number) => ({ id: `00000000-0000-0000-0000-00000000000${n}`, source_id: `a/k${n}`, title: `t${n}`, updated_at: `2026-12-23 10:00:0${n}.123456+00` });
const isList = (sql: string) => /ORDER BY/.test(sql);

describe("likePrefix", () => {
  it("is null without a prefix and escapes LIKE metacharacters", () => {
    expect(likePrefix(undefined)).toBeNull();
    expect(likePrefix("a%b_c\\/")).toBe("a\\%b\\_c\\\\/%");
  });
});

describe("PgDocumentCatalog", () => {
  it("count returns a number and passes the escaped prefix", async () => {
    const { catalog, calls } = make((sql) => (/count\(\*\)/.test(sql) ? [{ n: "7" }] : []));
    await expect(catalog.count(TENANT, "agent-notes", "u_1/")).resolves.toBe(7);
    expect(calls.find((c) => /count\(\*\)/.test(c.sql))!.params).toEqual([TENANT, "agent-notes", "u\\_1/%"]);
  });

  it("exists is true only when a row comes back", async () => {
    expect(await make((sql) => (/SELECT 1/.test(sql) ? [{}] : [])).catalog.exists(TENANT, "agent-notes", "a/k")).toBe(true);
    expect(await make(() => []).catalog.exists(TENANT, "agent-notes", "a/k")).toBe(false);
  });

  it("find returns the entry with an ISO update time, or null when absent", async () => {
    const hit = make((sql) => (/source_id = \$3 LIMIT 1/.test(sql) && /title/.test(sql) ? [{ source_id: "a/k", title: "T", updated_at: "2026-12-23 10:00:01.5+00" }] : []));
    await expect(hit.catalog.find(TENANT, "agent-notes", "a/k")).resolves.toEqual({ sourceId: "a/k", title: "T", updatedAt: "2026-12-23T10:00:01.500Z" });
    expect(hit.calls.find((c) => /LIMIT 1/.test(c.sql))!.params).toEqual([TENANT, "agent-notes", "a/k"]);
    await expect(make(() => []).catalog.find(TENANT, "agent-notes", "a/k")).resolves.toBeNull();
  });

  it("list overfetches by one, trims, and mints a cursor the next call accepts", async () => {
    const { catalog, calls } = make((sql) => (isList(sql) ? [row(3), row(2), row(1)] : []));
    const page = await catalog.list(TENANT, "agent-notes", { order: "newest", limit: 2 });
    expect(page.items.map((i) => i.sourceId)).toEqual(["a/k3", "a/k2"]);
    expect(page.items[0]!.updatedAt).toBe("2026-12-23T10:00:03.123Z");
    expect(page.nextCursor).toBeDefined();
    expect(calls.find((c) => isList(c.sql))!.params!.at(-1)).toBe(3);

    await catalog.list(TENANT, "agent-notes", { order: "newest", limit: 2, cursor: page.nextCursor });
    const second = calls.filter((c) => isList(c.sql))[1]!.params!;
    expect(second[3]).toBe("2026-12-23 10:00:02.123456+00");
    expect(second[4]).toBe(row(2).id);
  });

  it("list has no nextCursor on a short page and uses ascending SQL for oldest", async () => {
    const { catalog, calls } = make((sql) => (isList(sql) ? [row(1)] : []));
    const page = await catalog.list(TENANT, "agent-notes", { order: "oldest", limit: 5 });
    expect(page.nextCursor).toBeUndefined();
    expect(calls.find((c) => isList(c.sql))!.sql).toMatch(/ORDER BY updated_at ASC/);
  });

  it("rejects a malformed cursor before touching the database", async () => {
    const { catalog, calls } = make(() => []);
    await expect(catalog.list(TENANT, "agent-notes", { order: "newest", limit: 2, cursor: "nope" })).rejects.toBeInstanceOf(MalformedDocumentCatalogCursorError);
    expect(calls).toHaveLength(0);
  });
});
