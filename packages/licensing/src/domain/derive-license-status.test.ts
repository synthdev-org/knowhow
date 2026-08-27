import { describe, expect, it } from "vitest";

import { deriveLicenseStatus, WARNING_WINDOW_MS } from "./derive-license-status.js";

const NOW = new Date("2026-08-04T00:00:00.000Z");

describe("deriveLicenseStatus", () => {
  it("is valid when notValidSince is null", () => {
    expect(deriveLicenseStatus({ notValidSince: null, notValidReason: null }, NOW)).toEqual({ state: "valid" });
  });

  it("is valid when notValidSince is scheduled into the future (a scheduled trial expiry)", () => {
    const future = new Date(NOW.getTime() + 14 * 24 * 60 * 60 * 1000);
    expect(deriveLicenseStatus({ notValidSince: future, notValidReason: "trial_expired" }, NOW)).toEqual({ state: "valid" });
  });

  it("is warning at exactly 0 elapsed ms since notValidSince", () => {
    const result = deriveLicenseStatus({ notValidSince: NOW, notValidReason: "expired" }, NOW);
    expect(result).toEqual({
      state: "warning",
      reason: "expired",
      notValidSince: NOW,
      disablesAt: new Date(NOW.getTime() + WARNING_WINDOW_MS),
    });
  });

  it("is warning 10 days after notValidSince", () => {
    const tenDaysAgo = new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000);
    const result = deriveLicenseStatus({ notValidSince: tenDaysAgo, notValidReason: "expired" }, NOW);
    expect(result.state).toBe("warning");
  });

  it("is disabled at exactly the 30-day boundary", () => {
    const thirtyDaysAgo = new Date(NOW.getTime() - WARNING_WINDOW_MS);
    const result = deriveLicenseStatus({ notValidSince: thirtyDaysAgo, notValidReason: "revoked" }, NOW);
    expect(result).toEqual({ state: "disabled", reason: "revoked", notValidSince: thirtyDaysAgo });
  });

  it("is disabled well past 30 days (a long-dead token dated at its own notAfter)", () => {
    const thirtyOneDaysAgo = new Date(NOW.getTime() - 31 * 24 * 60 * 60 * 1000);
    const result = deriveLicenseStatus({ notValidSince: thirtyOneDaysAgo, notValidReason: "expired" }, NOW);
    expect(result).toEqual({ state: "disabled", reason: "expired", notValidSince: thirtyOneDaysAgo });
  });

  it("fails closed to disabled/data_integrity_error if notValidSince is set with no reason (defensive — should not happen through this module's own writers)", () => {
    const past = new Date(NOW.getTime() - 1000);
    expect(deriveLicenseStatus({ notValidSince: past, notValidReason: null }, NOW)).toEqual({
      state: "disabled",
      reason: "data_integrity_error",
      notValidSince: past,
    });
  });

  it("fails closed even when notValidSince (with no reason) is only just past — no 30-day grace for an untrustworthy record", () => {
    const result = deriveLicenseStatus({ notValidSince: NOW, notValidReason: null }, NOW);
    expect(result.state).toBe("disabled");
  });
});
