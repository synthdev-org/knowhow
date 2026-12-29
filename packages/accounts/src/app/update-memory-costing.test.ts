import { describe, expect, it, vi } from "vitest";

import { ForbiddenError, ValidationError } from "../domain/errors.js";
import { view } from "./memory-costing-fixtures.test-util.js";
import { UpdateMemoryCosting } from "./update-memory-costing.js";

function setup(expiryEnabled = true) {
  const memoryCostingAdmin = {
    get: vi.fn(async () => view()),
    set: vi.fn(async (_t: string, p: object) => view({ ...p, isDefault: false })),
  };
  const auditLog = vi.fn();
  const settingsChanged = vi.fn();
  const updated = vi.fn();
  const uc = new UpdateMemoryCosting({ memoryCostingAdmin, expiryEnabled, auditLog, settingsChanged, updated });
  return { memoryCostingAdmin, auditLog, settingsChanged, updated, uc };
}
const admin = { actingRole: "admin", actingUserId: "u1", tenantId: "t-a" } as const;

describe("UpdateMemoryCosting", () => {
  it("member is Forbidden and no port is touched", async () => {
    const { uc, memoryCostingAdmin, auditLog } = setup();
    await expect(uc.execute({ ...admin, actingRole: "member", patch: { observationsEnabled: true } })).rejects.toBeInstanceOf(ForbiddenError);
    expect(memoryCostingAdmin.get).not.toHaveBeenCalled();
    expect(memoryCostingAdmin.set).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalled();
  });

  it.each([{}, { clusterSizeCap: 1 }, { alertPct: 101 }, { bogus: 1 }])("invalid patch %j gives ValidationError before the port", async (patch) => {
    const { uc, memoryCostingAdmin } = setup();
    await expect(uc.execute({ ...admin, patch: patch as never })).rejects.toBeInstanceOf(ValidationError);
    expect(memoryCostingAdmin.set).not.toHaveBeenCalled();
  });

  it("enabling reflect needs a reflect spend limit (checked on the merged state); a limit makes it pass", async () => {
    const { uc, memoryCostingAdmin } = setup();
    await expect(uc.execute({ ...admin, patch: { reflectEnabled: true } })).rejects.toBeInstanceOf(ValidationError);
    await expect(uc.execute({ ...admin, patch: { reflectEnabled: true, perRunTokenCap: 100 } })).rejects.toBeInstanceOf(ValidationError); // observations' cap does not budget reflect
    expect(memoryCostingAdmin.set).not.toHaveBeenCalled();
    await uc.execute({ ...admin, patch: { reflectEnabled: true, reflectSpendLimitMicroUsd: 1_000_000 } });
    expect(memoryCostingAdmin.set).toHaveBeenCalledOnce();
  });

  it("clearing the reflect limit while reflect is on is refused; turning reflect off is always allowed", async () => {
    const { uc, memoryCostingAdmin } = setup();
    memoryCostingAdmin.get.mockResolvedValue(view({ reflectEnabled: true, reflectSpendLimitMicroUsd: 5 }));
    await expect(uc.execute({ ...admin, patch: { reflectSpendLimitMicroUsd: null } })).rejects.toBeInstanceOf(ValidationError);
    await uc.execute({ ...admin, patch: { reflectEnabled: false, reflectSpendLimitMicroUsd: null } });
    expect(memoryCostingAdmin.set).toHaveBeenCalledOnce();
  });

  it("rejects defaultTtlDays when expiry is disabled, accepts clearing it", async () => {
    const { uc, memoryCostingAdmin } = setup(false);
    await expect(uc.execute({ ...admin, patch: { defaultTtlDays: 30 } })).rejects.toBeInstanceOf(ValidationError);
    expect(memoryCostingAdmin.set).not.toHaveBeenCalled();
    await uc.execute({ ...admin, patch: { defaultTtlDays: null } });
    expect(memoryCostingAdmin.set).toHaveBeenCalledOnce();
  });

  it("enabling observations needs a spend limit or a per-run token cap, checked on the merged state", async () => {
    const { uc, memoryCostingAdmin } = setup();
    const err = await uc.execute({ ...admin, patch: { observationsEnabled: true } }).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.field).toBe("observationsEnabled");
    expect(memoryCostingAdmin.set).not.toHaveBeenCalled();
    await uc.execute({ ...admin, patch: { observationsEnabled: true, perRunTokenCap: 1000 } });
    await uc.execute({ ...admin, patch: { observationsEnabled: true, spendLimitMicroUsd: 1_000_000 } });
    expect(memoryCostingAdmin.set).toHaveBeenCalledTimes(2);
    // already enabled with a limit: clearing the last budget is refused; an unrelated edit is not
    memoryCostingAdmin.get.mockResolvedValue(view({ observationsEnabled: true, spendLimitMicroUsd: 5_000_000 }));
    await expect(uc.execute({ ...admin, patch: { spendLimitMicroUsd: null } })).rejects.toBeInstanceOf(ValidationError);
    await uc.execute({ ...admin, patch: { clusterSizeCap: 9 } });
    expect(memoryCostingAdmin.set).toHaveBeenCalledTimes(3);
  });

  it("delegates with the input tenant, audits actor/tenant/fields/scalars and counts each field", async () => {
    const { uc, memoryCostingAdmin, auditLog, settingsChanged, updated } = setup();
    await uc.execute({ ...admin, patch: { observationsEnabled: true, perRunTokenCap: 100, clusterSizeCap: 30 } });
    expect(memoryCostingAdmin.set).toHaveBeenCalledWith("t-a", { observationsEnabled: true, perRunTokenCap: 100, clusterSizeCap: 30 });
    expect(auditLog).toHaveBeenCalledWith("accounts.memory_costing_changed", {
      tenantId: "t-a",
      actingUserId: "u1",
      fields: ["observationsEnabled", "perRunTokenCap", "clusterSizeCap"],
      before: { observationsEnabled: false, perRunTokenCap: null, clusterSizeCap: 20 },
      after: { observationsEnabled: true, perRunTokenCap: 100, clusterSizeCap: 30 },
    });
    expect(settingsChanged.mock.calls).toEqual([["observationsEnabled"], ["perRunTokenCap"], ["clusterSizeCap"]]);
    expect(updated).toHaveBeenCalledTimes(1); // one per request, not per field
  });
});
