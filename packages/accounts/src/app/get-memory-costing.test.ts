import { describe, expect, it, vi } from "vitest";

import { GetMemoryCosting } from "./get-memory-costing.js";
import { view } from "./memory-costing-fixtures.test-util.js";

describe("GetMemoryCosting", () => {
  it.each(["admin", "member"] as const)("%s can read; tenant comes from input only", async (actingRole) => {
    const memoryCostingAdmin = { get: vi.fn(async () => view()) };
    await expect(new GetMemoryCosting({ memoryCostingAdmin }).execute({ actingRole, tenantId: "t-a" })).resolves.toEqual(view());
    expect(memoryCostingAdmin.get).toHaveBeenCalledWith("t-a");
  });
});
