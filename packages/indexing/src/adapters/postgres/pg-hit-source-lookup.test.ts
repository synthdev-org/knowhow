// Short-circuits and row mapping of PgHitSourceLookup against a faked pool (the SQL itself is trivial joins on primary keys).
import type { TenantResolver } from "@knowhow/tenancy";
import { describe, expect, it, vi } from "vitest";

import { PgHitSourceLookup, SELECT_HIT_SOURCES_SQL } from "./pg-hit-source-lookup.js";
import type { TenantPoolMap } from "./pg-pool.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const UUID = "22222222-2222-2222-2222-222222222222";
const tenantResolver = { resolve: vi.fn(async () => ({ ok: true as const, dbTarget: null })) } as unknown as TenantResolver;
const refused = { default: { connect: vi.fn(async () => { throw new Error("database must not be touched"); }) } } as unknown as TenantPoolMap;

describe("PgHitSourceLookup", () => {
  it("does not touch the database for no refs or non-uuid ids", async () => {
    const lookup = new PgHitSourceLookup(refused, tenantResolver);
    expect(await lookup.lookup({ viewer: null, viewerGroups: [], tenantId: TENANT, refs: [] })).toEqual([]);
    expect(await lookup.lookup({ viewer: null, viewerGroups: [], tenantId: TENANT, refs: [{ type: "chunk", id: "x'; DROP TABLE documents" }] })).toEqual([]);
  });

  it("reaches the database for an eligible request", async () => {
    await expect(new PgHitSourceLookup(refused, tenantResolver).lookup({ viewer: null, viewerGroups: [], tenantId: TENANT, refs: [{ type: "chunk", id: UUID }] })).rejects.toThrow(
      "database must not be touched",
    );
  });
});

describe("PgHitSourceLookup viewer predicate", () => {
  it("gates both the chunk and the proposition statement on the one viewer predicate", () => {
    expect(SELECT_HIT_SOURCES_SQL.match(/\(d\.visibility = 'org' OR d\.owner_subject = \$4::text\n\s+OR \(d\.visibility = 'group' AND d\.group_id = ANY\(\$5::uuid\[\]\)\)\)/g)).toHaveLength(2);
    expect(SELECT_HIT_SOURCES_SQL).not.toMatch(/owner_subject[^)]*(IS\s+(NOT\s+)?NULL|COALESCE|IS NOT DISTINCT FROM)/i);
  });

  it("binds the viewer as $4", async () => {
    const seen: unknown[][] = [];
    const pools = {
      default: { connect: async () => ({ query: async (_sql: string, params?: unknown[]) => { seen.push(params ?? []); return { rows: [] }; }, release: () => {} }) },
    } as unknown as TenantPoolMap;
    await new PgHitSourceLookup(pools, tenantResolver).lookup({ viewer: "user:a", viewerGroups: [], tenantId: TENANT, refs: [{ type: "chunk", id: UUID }] });
    expect(seen.find((p) => p.length > 1)![3]).toBe("user:a");
  });
});

describe("PgHitSourceLookup visibility (plan-memory-reflect.md D7)", () => {
  it("selects the parent document's visibility on both statements and maps it onto each row", async () => {
    expect(SELECT_HIT_SOURCES_SQL.match(/d\.visibility(?!\s*=)/g)).toHaveLength(2);
    const pools = {
      default: {
        connect: async () => ({
          query: async () => ({ rows: [{ ref_type: "chunk", ref_id: UUID, source: "agent-notes", visibility: "private" }] }),
          release: () => {},
        }),
      },
    } as unknown as TenantPoolMap;
    const rows = await new PgHitSourceLookup(pools, tenantResolver).lookup({ viewer: "user:a", viewerGroups: [], tenantId: TENANT, refs: [{ type: "chunk", id: UUID }] });
    expect(rows).toEqual([{ ref: { type: "chunk", id: UUID }, source: "agent-notes", visibility: "private" }]);
  });
});
