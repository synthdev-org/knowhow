// Unit test for the shared per-tenant Tier 1 license gate (rule-testing
// rule 4 — fakes/mocks only at ports; rule 1 — new branchy logic needs a
// unit test in the same change). Mirrors decide-license-gate.test.ts's own
// style for exercising every `LicenseGateOutcome` branch.

import { describe, expect, it, vi } from "vitest";

import type { LicenseStatus } from "@knowhow/licensing";

import { isSsoLicenseGateOpen } from "./sso-provider-license-gate.js";

const VALID_STATUS: LicenseStatus = { state: "valid" };
const WARNING_STATUS: LicenseStatus = {
  state: "warning",
  reason: "subscription_lapsed",
  notValidSince: new Date("2026-09-10T00:00:00.000Z"),
  disablesAt: new Date("2026-09-20T00:00:00.000Z"),
};
const DISABLED_STATUS: LicenseStatus = { state: "disabled", reason: "expired", notValidSince: new Date("2026-09-01T00:00:00.000Z") };

describe("isSsoLicenseGateOpen", () => {
  it("allows when licenseStatusProvider is undefined (self-hosted mode — Gate 2 already gated at boot)", async () => {
    const result = await isSsoLicenseGateOpen({}, "tenant-1", "configure");
    expect(result).toBe(true);
  });

  it("allows on a valid license", async () => {
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue(VALID_STATUS) };
    const result = await isSsoLicenseGateOpen({ licenseStatusProvider }, "tenant-1", "configure");
    expect(result).toBe(true);
  });

  it("allows on a warning-state license", async () => {
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue(WARNING_STATUS) };
    const result = await isSsoLicenseGateOpen({ licenseStatusProvider }, "tenant-1", "configure");
    expect(result).toBe(true);
  });

  it("denies on a disabled license", async () => {
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue(DISABLED_STATUS) };
    const result = await isSsoLicenseGateOpen({ licenseStatusProvider }, "tenant-1", "configure");
    expect(result).toBe(false);
  });

  it("denies when getStatus throws (the `error` outcome — architecture rule 12)", async () => {
    const licenseStatusProvider = { getStatus: vi.fn().mockRejectedValue(new Error("boom")) };
    const result = await isSsoLicenseGateOpen({ licenseStatusProvider }, "tenant-1", "configure");
    expect(result).toBe(false);
  });

  it("increments the denied counter exactly once per denial", async () => {
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue(DISABLED_STATUS) };
    const licenseGateDeniedCounter = { add: vi.fn() };
    await isSsoLicenseGateOpen({ licenseStatusProvider, licenseGateDeniedCounter }, "tenant-1", "configure");
    expect(licenseGateDeniedCounter.add).toHaveBeenCalledTimes(1);
    expect(licenseGateDeniedCounter.add).toHaveBeenCalledWith(1);
  });

  it("never increments the denied counter on an allow", async () => {
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue(VALID_STATUS) };
    const licenseGateDeniedCounter = { add: vi.fn() };
    await isSsoLicenseGateOpen({ licenseStatusProvider, licenseGateDeniedCounter }, "tenant-1", "configure");
    expect(licenseGateDeniedCounter.add).not.toHaveBeenCalled();
  });

  it("passes the given tenantId through to getStatus", async () => {
    const licenseStatusProvider = { getStatus: vi.fn().mockResolvedValue(VALID_STATUS) };
    await isSsoLicenseGateOpen({ licenseStatusProvider }, "tenant-42", "disable");
    expect(licenseStatusProvider.getStatus).toHaveBeenCalledWith("tenant-42");
  });
});
