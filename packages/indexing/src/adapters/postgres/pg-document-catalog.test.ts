// Unit coverage for PgDocumentCatalog (rule-testing rule 1): fake pool, as pg-reconciliation-source.test.ts does.
// Real index use and keyset behaviour are proven in pg-document-catalog.integration.test.ts.

import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import {
  COUNT_ALL_DOCUMENTS_SQL,
  COUNT_DOCUMENTS_SQL,
  DOCUMENT_EXISTS_SQL,
  FIND_DOCUMENT_SQL,
  LIST_DOCUMENTS_NEWEST_SQL,
  LIST_EXPIRED_DOCUMENTS_SQL,
  LIST_GROUP_NOTES_SQL,
  LIST_DOCUMENTS_OLDEST_SQL,
  likePrefix,
  MalformedDocumentCatalogCursorError,
  PgDocumentCatalog,
} from "./pg-document-catalog.js";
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

const row = (n: number) => ({ id: `00000000-0000-0000-0000-00000000000${n}`, source_id: `a/k${n}`, title: `t${n}`, visibility: "org", updated_at: `2026-12-23 10:00:0${n}.123456+00` });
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
    await expect(catalog.count(TENANT, "agent-notes", "user:v", [], "u_1/")).resolves.toBe(7);
    expect(calls.find((c) => /count\(\*\)/.test(c.sql))!.params).toEqual([TENANT, "agent-notes", "u\\_1/%", "user:v", []]);
  });

  it("exists is true only when a row comes back", async () => {
    expect(await make((sql) => (/SELECT 1/.test(sql) ? [{}] : [])).catalog.exists(TENANT, "agent-notes", "a/k", null, [])).toBe(true);
    expect(await make(() => []).catalog.exists(TENANT, "agent-notes", "a/k", null, [])).toBe(false);
  });

  it("find returns the entry with an ISO update time, or null when absent", async () => {
    const hit = make((sql) => (/source_id = \$3 AND/.test(sql) && /title/.test(sql) ? [{ source_id: "a/k", title: "T", visibility: "private", updated_at: "2026-12-23 10:00:01.5+00" }] : []));
    await expect(hit.catalog.find(TENANT, "agent-notes", "a/k", null, [])).resolves.toEqual({ sourceId: "a/k", title: "T", visibility: "private", updatedAt: "2026-12-23T10:00:01.500Z" });
    expect(hit.calls.find((c) => /LIMIT 1/.test(c.sql))!.params).toEqual([TENANT, "agent-notes", "a/k", null, []]);
    await expect(make(() => []).catalog.find(TENANT, "agent-notes", "a/k", null, [])).resolves.toBeNull();
  });

  it("list overfetches by one, trims, and mints a cursor the next call accepts", async () => {
    const { catalog, calls } = make((sql) => (isList(sql) ? [row(3), row(2), row(1)] : []));
    const page = await catalog.list(TENANT, "agent-notes", { viewer: null, viewerGroups: [], order: "newest", limit: 2 });
    expect(page.items.map((i) => i.sourceId)).toEqual(["a/k3", "a/k2"]);
    expect(page.items[0]!.updatedAt).toBe("2026-12-23T10:00:03.123Z");
    expect(page.nextCursor).toBeDefined();
    expect(calls.find((c) => isList(c.sql))!.params![5]).toBe(3);

    await catalog.list(TENANT, "agent-notes", { viewer: null, viewerGroups: [], order: "newest", limit: 2, cursor: page.nextCursor });
    const second = calls.filter((c) => isList(c.sql))[1]!.params!;
    expect(second[3]).toBe("2026-12-23 10:00:02.123456+00");
    expect(second[4]).toBe(row(2).id);
  });

  it("list has no nextCursor on a short page and uses ascending SQL for oldest", async () => {
    const { catalog, calls } = make((sql) => (isList(sql) ? [row(1)] : []));
    const page = await catalog.list(TENANT, "agent-notes", { viewer: null, viewerGroups: [], order: "oldest", limit: 5 });
    expect(page.nextCursor).toBeUndefined();
    expect(calls.find((c) => isList(c.sql))!.sql).toMatch(/ORDER BY d\.updated_at ASC/);
  });

  it("rejects a malformed cursor before touching the database", async () => {
    const { catalog, calls } = make(() => []);
    await expect(catalog.list(TENANT, "agent-notes", { viewer: null, viewerGroups: [], order: "newest", limit: 2, cursor: "nope" })).rejects.toBeInstanceOf(MalformedDocumentCatalogCursorError);
    expect(calls).toHaveLength(0);
  });
});

describe("PgDocumentCatalog viewer predicate (SQL text pins)", () => {
  const VIEWER = /\(d\.visibility = 'org' OR d\.owner_subject = \$\d+::text\s+OR \(d\.visibility = 'group' AND d\.group_id = ANY\(\$\d+::uuid\[\]\)\)\)/;

  it.each([
    ["count", COUNT_DOCUMENTS_SQL],
    ["exists", DOCUMENT_EXISTS_SQL],
    ["find", FIND_DOCUMENT_SQL],
    ["list newest", LIST_DOCUMENTS_NEWEST_SQL],
    ["list oldest", LIST_DOCUMENTS_OLDEST_SQL],
  ])("%s carries the viewer predicate, never a null-widening form", (_name, sql) => {
    expect(sql).toMatch(VIEWER);
    expect(sql).not.toMatch(/owner_subject[^)]*(IS\s+(NOT\s+)?NULL|COALESCE|IS NOT DISTINCT FROM)/i);
    expect(sql).not.toMatch(/COALESCE\([^)]*(visibility|owner_subject)/i);
  });

  it("countAll is the one writer-side statement and names no viewer column", () => {
    expect(COUNT_ALL_DOCUMENTS_SQL).not.toMatch(/visibility|owner_subject/);
  });

  it("every member read binds the viewer, a null viewer included", async () => {
    const { catalog, calls } = make((sql) => (/count\(\*\)/.test(sql) ? [{ n: "1" }] : []));
    await catalog.count(TENANT, "agent-notes", null, []);
    await catalog.exists(TENANT, "agent-notes", "a/k", "user:a", []);
    await catalog.list(TENANT, "agent-notes", { viewer: null, viewerGroups: [], order: "newest", limit: 2 });
    const withParams = calls.filter((c) => (c.params?.length ?? 0) > 1);
    expect(withParams[0]!.params).toEqual([TENANT, "agent-notes", null, null, []]);
    expect(withParams[1]!.params).toEqual([TENANT, "agent-notes", "a/k", "user:a", []]);
    expect(withParams[2]!.params![6]).toBeNull();
    expect(withParams[2]!.params![7]).toEqual([]);
  });

  it("binds the viewer's group set sorted and deduplicated; a null viewer or a malformed id never widens it (plan-memory-groups.md D1)", async () => {
    const G1 = "11111111-1111-1111-1111-111111111111";
    const G2 = "22222222-2222-2222-2222-222222222222";
    const { catalog, calls } = make(() => [{ n: "0" }]);
    await catalog.count(TENANT, "agent-notes", "user:a", [G2, G1, G2, "not-a-uuid", "'; DROP TABLE x"]);
    await catalog.count(TENANT, "agent-notes", null, [G1]);
    const bound = calls.filter((c) => (c.params?.length ?? 0) > 1).map((c) => c.params![4]);
    expect(bound).toEqual([[G1, G2], []]);
  });

  it("countAll binds no viewer", async () => {
    const { catalog, calls } = make(() => [{ n: "9" }]);
    await expect(catalog.countAll(TENANT, "agent-notes", "u/")).resolves.toBe(9);
    expect(calls.find((c) => (c.params?.length ?? 0) > 1)!.params).toEqual([TENANT, "agent-notes", "u/%"]);
  });

  describe("listExpired (writer side)", () => {
    const exp = (n: number) => ({ id: `00000000-0000-0000-0000-00000000000${n}`, source_id: `a/k${n}`, visibility: "private", expires_at: `2026-12-23 10:00:0${n}.123456+00` });

    it("names no viewer column and selects no body", () => {
      expect(LIST_EXPIRED_DOCUMENTS_SQL).not.toMatch(/visibility\s*=|owner_subject|COALESCE|content/i);
      expect(LIST_EXPIRED_DOCUMENTS_SQL).not.toMatch(/\bd\.(content|title)\b/);
    });

    it("pages by overfetch, mints a microsecond cursor, and the cursor resumes after the last row", async () => {
      const { catalog, calls } = make(() => [exp(1), exp(2), exp(3)]);
      const first = await catalog.listExpired(TENANT, "agent-notes", { now: "2027-01-01T00:00:00Z", limit: 2 });
      expect(first.items.map((i) => i.sourceId)).toEqual(["a/k1", "a/k2"]);
      expect(first.items[0]).toEqual({ sourceId: "a/k1", visibility: "private", expiresAt: "2026-12-23T10:00:01.123Z" });
      expect(first.nextCursor).toBeDefined();
      expect(calls.find((c) => c.params?.length === 6)!.params).toEqual([TENANT, "agent-notes", "2027-01-01T00:00:00Z", null, null, 3]);
      await catalog.listExpired(TENANT, "agent-notes", { now: "2027-01-01T00:00:00Z", limit: 2, cursor: first.nextCursor! });
      const p = calls.filter((c) => c.params?.length === 6)[1]!.params!;
      expect(p[3]).toBe("2026-12-23 10:00:02.123456+00");
      expect(p[4]).toBe("00000000-0000-0000-0000-000000000002");
    });

    it("last page has no cursor; a foreign or malformed cursor is a client error", async () => {
      const { catalog } = make(() => [exp(1)]);
      await expect(catalog.listExpired(TENANT, "agent-notes", { now: "2027-01-01T00:00:00Z", limit: 2 })).resolves.toEqual({
        items: [{ sourceId: "a/k1", visibility: "private", expiresAt: "2026-12-23T10:00:01.123Z" }],
      });
      await expect(catalog.listExpired(TENANT, "agent-notes", { now: "x", limit: 2, cursor: "garbage" })).rejects.toBeInstanceOf(MalformedDocumentCatalogCursorError);
    });
  });

  describe("listGroupNotes (writer side, G3 hygiene)", () => {
    const G = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const gr = (n: number) => ({ id: `00000000-0000-0000-0000-00000000000${n}`, source_id: `a/k${n}`, group_id: G, updated_at: `2026-12-23 10:00:0${n}.123456+00` });

    it("names no viewer predicate, selects no body, and only reads group rows of one source and tenant", () => {
      expect(LIST_GROUP_NOTES_SQL).not.toMatch(/owner_subject|COALESCE|ANY\(|\$1[0-9]/);
      expect(LIST_GROUP_NOTES_SQL).not.toMatch(/\bd\.(content|title)\b/);
      expect(LIST_GROUP_NOTES_SQL).toMatch(/d\.tenant_id = \$1 AND d\.source = \$2 AND d\.visibility = 'group' AND d\.group_id IS NOT NULL/);
    });

    it("pages by overfetch with an (updated_at, id) cursor that resumes after the last row, and the last page has no cursor", async () => {
      const { catalog, calls } = make(() => [gr(1), gr(2), gr(3)]);
      const first = await catalog.listGroupNotes(TENANT, "agent-notes", { limit: 2 });
      expect(first.items).toEqual([{ sourceId: "a/k1", groupId: G }, { sourceId: "a/k2", groupId: G }]);
      expect(first.nextCursor).toBeDefined();
      const q = calls.filter((c) => c.params?.length === 5);
      expect(q[0]!.params).toEqual([TENANT, "agent-notes", null, null, 3]);
      await catalog.listGroupNotes(TENANT, "agent-notes", { limit: 2, cursor: first.nextCursor! });
      expect(calls.filter((c) => c.params?.length === 5)[1]!.params).toEqual([TENANT, "agent-notes", "2026-12-23 10:00:02.123456+00", "00000000-0000-0000-0000-000000000002", 3]);
      const { catalog: last } = make(() => [gr(1)]);
      await expect(last.listGroupNotes(TENANT, "agent-notes", { limit: 2 })).resolves.toEqual({ items: [{ sourceId: "a/k1", groupId: G }] });
    });

    it("a foreign or malformed cursor is a client error", async () => {
      const { catalog } = make(() => []);
      await expect(catalog.listGroupNotes(TENANT, "agent-notes", { limit: 2, cursor: "garbage" })).rejects.toBeInstanceOf(MalformedDocumentCatalogCursorError);
    });
  });
});
