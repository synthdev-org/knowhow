// Unit majority for the pure `assertTenantContext` guard (rule-testing rule
// 1 — new logic requires a unit test in the same change; rule 9 — edge
// cases live in unit tests, at the cheapest layer). No Postgres/I/O
// involved — this is the whole point of splitting the guard out of the
// adapter (see tenant-context.ts's header comment).

import { describe, expect, it } from "vitest";

import { RlsTenantMismatchError } from "./errors.js";
import { assertTenantContext } from "./tenant-context.js";

describe("assertTenantContext", () => {
  it("returns normally when the current setting matches the requested tenant id", () => {
    expect(() => assertTenantContext("tenant-a", "tenant-a")).not.toThrow();
  });

  it("throws RlsTenantMismatchError with the expected/actual fields when the setting mismatches", () => {
    try {
      assertTenantContext("tenant-b", "tenant-a");
      expect.unreachable("expected assertTenantContext to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RlsTenantMismatchError);
      const mismatch = error as RlsTenantMismatchError;
      expect(mismatch.expectedTenantId).toBe("tenant-a");
      expect(mismatch.actualSetting).toBe("tenant-b");
    }
  });

  it("throws RlsTenantMismatchError with a null actualSetting when the session GUC was never set", () => {
    try {
      assertTenantContext(null, "tenant-a");
      expect.unreachable("expected assertTenantContext to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RlsTenantMismatchError);
      const mismatch = error as RlsTenantMismatchError;
      expect(mismatch.expectedTenantId).toBe("tenant-a");
      expect(mismatch.actualSetting).toBeNull();
    }
  });
});
