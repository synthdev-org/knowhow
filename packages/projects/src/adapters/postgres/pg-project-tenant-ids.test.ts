import { describe, expect, it, vi } from "vitest";

import { PgProjectTenantIds } from "./pg-project-tenant-ids.js";

describe("PgProjectTenantIds", () => {
  it("returns the tenant ids from the function and always releases the connection", async () => {
    const release = vi.fn();
    const query = vi.fn().mockResolvedValue({ rows: [{ tenant_id: "a" }, { tenant_id: "b" }] });
    const ids = new PgProjectTenantIds({ default: { connect: async () => ({ query, release }) } } as never);
    expect(await ids.list()).toEqual(["a", "b"]);
    expect(query.mock.calls[0]![0]).toContain("project_source_active_tenant_ids()");
    expect(release).toHaveBeenCalledOnce();
  });

  it("releases the connection when the query fails", async () => {
    const release = vi.fn();
    const ids = new PgProjectTenantIds({ default: { connect: async () => ({ query: async () => { throw new Error("x"); }, release }) } } as never);
    await expect(ids.list()).rejects.toThrow("x");
    expect(release).toHaveBeenCalledOnce();
  });

  it("fails clearly with no default pool", async () => {
    await expect(new PgProjectTenantIds({} as never).list()).rejects.toThrow("default connection pool");
  });
});
