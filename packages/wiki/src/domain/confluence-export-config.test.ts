// Unit coverage for isExportLeaseActive — this pure predicate has to agree,
// at every instant including the exact boundary, with claimExportLease's own
// SQL WHERE clause (pg-confluence-export-config-store.ts's
// CLAIM_EXPORT_LEASE_SQL), since it is that SQL's documented JS-side mirror
// (this file's own header comment on isExportLeaseActive). No prior test
// exercised the exact leaseDurationMs boundary.

import { describe, expect, it } from "vitest";

import { isExportLeaseActive } from "./confluence-export-config.js";

const CLAIMED_AT = "2026-08-12T00:00:00.000Z";
const LEASE_DURATION_MS = 60_000;

describe("isExportLeaseActive", () => {
  it("returns false when there is no claim at all", () => {
    expect(isExportLeaseActive(null, new Date(CLAIMED_AT), LEASE_DURATION_MS)).toBe(false);
  });

  it("returns true well within the lease duration", () => {
    const now = new Date("2026-08-12T00:00:30.000Z");
    expect(isExportLeaseActive(CLAIMED_AT, now, LEASE_DURATION_MS)).toBe(true);
  });

  it("returns true at the exact leaseDurationMs boundary, matching claimExportLease's SQL (elapsed > leaseDurationMs is required to reclaim)", () => {
    const now = new Date(new Date(CLAIMED_AT).getTime() + LEASE_DURATION_MS);
    expect(isExportLeaseActive(CLAIMED_AT, now, LEASE_DURATION_MS)).toBe(true);
  });

  it("returns false once elapsed exceeds leaseDurationMs by even one millisecond", () => {
    const now = new Date(new Date(CLAIMED_AT).getTime() + LEASE_DURATION_MS + 1);
    expect(isExportLeaseActive(CLAIMED_AT, now, LEASE_DURATION_MS)).toBe(false);
  });
});
