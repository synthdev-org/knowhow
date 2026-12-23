// Short-circuits and row mapping of PgHitSourceLookup against a faked pool (the SQL itself is trivial joins on primary keys).
import type { TenantResolver } from "@knowhow/tenancy";
import { describe, expect, it, vi } from "vitest";

import { PgHitSourceLookup } from "./pg-hit-source-lookup.js";
import type { TenantPoolMap } from "./pg-pool.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const UUID = "22222222-2222-2222-2222-222222222222";
const tenantResolver = { resolve: vi.fn(async () => ({ ok: true as const, dbTarget: null })) } as unknown as TenantResolver;
const refused = { default: { connect: vi.fn(async () => { throw new Error("database must not be touched"); }) } } as unknown as TenantPoolMap;

describe("PgHitSourceLookup", () => {
  it("does not touch the database for no refs or non-uuid ids", async () => {
    const lookup = new PgHitSourceLookup(refused, tenantResolver);
    expect(await lookup.lookup({ tenantId: TENANT, refs: [] })).toEqual([]);
    expect(await lookup.lookup({ tenantId: TENANT, refs: [{ type: "chunk", id: "x'; DROP TABLE documents" }] })).toEqual([]);
  });

  it("reaches the database for an eligible request", async () => {
    await expect(new PgHitSourceLookup(refused, tenantResolver).lookup({ tenantId: TENANT, refs: [{ type: "chunk", id: UUID }] })).rejects.toThrow(
      "database must not be touched",
    );
  });
});
