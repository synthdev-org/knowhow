// Unit tests for RlsTenantMismatchError (rule-testing rule 1 — new logic
// needs a unit test in the same change). Pins the exact message text and
// `.name` for both branches of the "unset" vs. "mismatched setting" ternary
// (errors.ts's own header comment) — downstream callers discriminate this
// error via `instanceof` (see managed-tenant-source.ts), but the message
// itself is operator-facing observability text that must actually say what
// went wrong, not just exist.

import { describe, expect, it } from "vitest";

import { RlsTenantMismatchError } from "./errors.js";

describe("RlsTenantMismatchError", () => {
  it("reports an unset session app.tenant_id distinctly from a mismatched one", () => {
    const error = new RlsTenantMismatchError("tenant-a", null);

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("RlsTenantMismatchError");
    expect(error.expectedTenantId).toBe("tenant-a");
    expect(error.actualSetting).toBeNull();
    expect(error.message).toBe(
      "licensing.tenant_state read for tenant tenant-a, but session app.tenant_id was unset",
    );
  });

  it("reports the actual mismatched setting when the session variable was set to a different tenant", () => {
    const error = new RlsTenantMismatchError("tenant-a", "tenant-b");

    expect(error.name).toBe("RlsTenantMismatchError");
    expect(error.expectedTenantId).toBe("tenant-a");
    expect(error.actualSetting).toBe("tenant-b");
    expect(error.message).toBe(
      'licensing.tenant_state read for tenant tenant-a, but session app.tenant_id was "tenant-b"',
    );
  });
});
