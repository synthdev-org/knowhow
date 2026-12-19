// Short-circuits of PgContainerProfileLookup (no database is touched: the pool throws if used). The SQL itself is proven in the integration test.
import type { TenantResolver } from "@knowhow/tenancy";
import { describe, expect, it, vi } from "vitest";

import { PgContainerProfileLookup } from "./pg-container-profile-lookup.js";
import type { TenantPoolMap } from "./pg-pool.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const UUID = "22222222-2222-2222-2222-222222222222";
const resolve = vi.fn(async () => ({ ok: true as const, dbTarget: null }));
const tenantResolver = { resolve } as unknown as TenantResolver;
const pools = { default: { connect: vi.fn(async () => { throw new Error("database must not be touched"); }) } } as unknown as TenantPoolMap;
const refs = [{ type: "chunk" as const, id: UUID }];
const make = (o: { enabled?: boolean; tenantIds?: string[] } = {}) =>
  new PgContainerProfileLookup(pools, tenantResolver, { profileSource: "conventions", enabled: o.enabled ?? true, tenantIds: o.tenantIds ?? [TENANT] });

describe("PgContainerProfileLookup short-circuits", () => {
  it("returns nothing when the feature is off", async () => {
    expect(await make({ enabled: false }).lookup({ tenantId: TENANT, accessLevel: "internal", refs })).toEqual([]);
  });
  it("returns nothing when the allowlist is empty", async () => {
    expect(await make({ tenantIds: [] }).lookup({ tenantId: TENANT, accessLevel: "internal", refs })).toEqual([]);
  });
  it("returns nothing for a tenant that is not allowlisted", async () => {
    expect(await make({ tenantIds: ["33333333-3333-3333-3333-333333333333"] }).lookup({ tenantId: TENANT, accessLevel: "internal", refs })).toEqual([]);
  });
  it("returns nothing when no hit is a code chunk or proposition, or the ids are not uuids", async () => {
    const lookup = make();
    expect(await lookup.lookup({ tenantId: TENANT, accessLevel: "internal", refs: [{ type: "summary", id: UUID }, { type: "community", id: UUID }] })).toEqual([]);
    expect(await lookup.lookup({ tenantId: TENANT, accessLevel: "internal", refs: [{ type: "chunk", id: "not-a-uuid'; DROP" }] })).toEqual([]);
    expect(await lookup.lookup({ tenantId: TENANT, accessLevel: "internal", refs: [] })).toEqual([]);
  });
  it("reaches the database only for an eligible request", async () => {
    await expect(make().lookup({ tenantId: TENANT, accessLevel: "internal", refs })).rejects.toThrow("database must not be touched");
  });
});
