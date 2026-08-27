// Unit test for DismissConflict (rule-testing rule 4 — faked ConflictAdmin
// port). Mirrors create-webhook-container.test.ts's exact shape: admin-only,
// member rejected before the port is ever touched.

import { describe, expect, it } from "vitest";

import { ForbiddenError } from "../domain/errors.js";
import { DismissConflict } from "./dismiss-conflict.js";
import { TENANT_ID, fakeConflictAdmin } from "./test-support.js";

const baseInput = { tenantId: TENANT_ID, conflictId: "conflict-1", note: "Not actually a conflict — same claim, different phrasing." };

describe("DismissConflict.execute", () => {
  it("rejects a member acting user before touching the ConflictAdmin port", async () => {
    const conflictAdmin = fakeConflictAdmin();
    const useCase = new DismissConflict({ conflictAdmin });

    await expect(useCase.execute({ actingRole: "member", ...baseInput })).rejects.toBeInstanceOf(ForbiddenError);
    expect(conflictAdmin.dismissConflictCalls).toEqual([]);
  });

  it("delegates to the ConflictAdmin port for an admin acting user", async () => {
    const conflictAdmin = fakeConflictAdmin();
    const useCase = new DismissConflict({ conflictAdmin });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toBeUndefined();
    expect(conflictAdmin.dismissConflictCalls).toEqual([baseInput]);
  });

  it("propagates the port's rejection (e.g. already-resolved) verbatim for an admin acting user", async () => {
    const alreadyResolved = new Error("already resolved");
    const conflictAdmin = fakeConflictAdmin({ dismissConflictError: alreadyResolved });
    const useCase = new DismissConflict({ conflictAdmin });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBe(alreadyResolved);
  });
});
