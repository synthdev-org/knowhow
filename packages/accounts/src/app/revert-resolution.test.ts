// Unit test for RevertResolution (rule-testing rule 4 — faked ConflictAdmin
// port). Mirrors create-webhook-container.test.ts's exact shape: admin-only,
// member rejected before the port is ever touched.

import { describe, expect, it } from "vitest";

import { ForbiddenError } from "../domain/errors.js";
import { RevertResolution } from "./revert-resolution.js";
import { TENANT_ID, fakeConflictAdmin } from "./test-support.js";

const baseInput = { tenantId: TENANT_ID, conflictId: "conflict-1", note: "The supersession was wrong — both facts are still current." };

describe("RevertResolution.execute", () => {
  it("rejects a member acting user before touching the ConflictAdmin port", async () => {
    const conflictAdmin = fakeConflictAdmin();
    const useCase = new RevertResolution({ conflictAdmin });

    await expect(useCase.execute({ actingRole: "member", ...baseInput })).rejects.toBeInstanceOf(ForbiddenError);
    expect(conflictAdmin.revertResolutionCalls).toEqual([]);
  });

  it("delegates to the ConflictAdmin port for an admin acting user", async () => {
    const conflictAdmin = fakeConflictAdmin();
    const useCase = new RevertResolution({ conflictAdmin });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toBeUndefined();
    expect(conflictAdmin.revertResolutionCalls).toEqual([baseInput]);
  });

  it("propagates the port's rejection (e.g. already-resolved) verbatim for an admin acting user", async () => {
    const alreadyResolved = new Error("already resolved");
    const conflictAdmin = fakeConflictAdmin({ revertResolutionError: alreadyResolved });
    const useCase = new RevertResolution({ conflictAdmin });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBe(alreadyResolved);
  });
});
