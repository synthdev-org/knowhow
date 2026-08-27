import { describe, expect, it } from "vitest";

import type { TenantSummary } from "@knowhow/tenancy";
import type { TenantStateAuditor } from "@knowhow/licensing";
import { TenantEntitlementReconciliation } from "./tenant-entitlement-reconciliation.js";

const MIN_AGE_MS = 60 * 60 * 1000; // 1 hour, matching spec-licensing.md Decision 4's default

function makeTenant(id: string, createdAt: Date): TenantSummary {
  return { id, createdAt };
}

/** Plain object-literal fake (rule-testing.md rule 4) — records the cutoff it was called with. */
function fakeTenantLister(candidates: TenantSummary[]) {
  const cutoffsSeen: Date[] = [];
  return {
    cutoffsSeen,
    async listCreatedBefore(cutoff: Date): Promise<TenantSummary[]> {
      cutoffsSeen.push(cutoff);
      return candidates;
    },
  };
}

/** Plain object-literal fake (rule-testing.md rule 4) — records the tenant-ID lists it was called with. */
function fakeTenantStateAuditor(withState: ReadonlySet<string>): Pick<TenantStateAuditor, "listTenantIdsWithState"> & {
  callsSeen: readonly string[][];
} {
  const callsSeen: string[][] = [];
  return {
    callsSeen,
    async listTenantIdsWithState(tenantIds: readonly string[]): Promise<ReadonlySet<string>> {
      callsSeen.push([...tenantIds]);
      return withState;
    },
  };
}

/** Plain object-literal fake (rule-testing.md rule 4) — records every orphan report it received. */
function fakeOnOrphanedTenant() {
  const calls: Array<{ tenant: TenantSummary; ageBucket: string }> = [];
  return {
    calls,
    fn: (tenant: TenantSummary, ageBucket: string) => {
      calls.push({ tenant, ageBucket });
    },
  };
}

describe("TenantEntitlementReconciliation", () => {
  it("does not call the state auditor or report anything when there are zero candidates", async () => {
    const tenantLister = fakeTenantLister([]);
    const tenantStateAuditor = fakeTenantStateAuditor(new Set());
    const onOrphanedTenant = fakeOnOrphanedTenant();
    const job = new TenantEntitlementReconciliation({
      tenantLister,
      tenantStateAuditor,
      clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
      onOrphanedTenant: onOrphanedTenant.fn,
      minAgeMs: MIN_AGE_MS,
    });

    await job.run();

    expect(tenantStateAuditor.callsSeen).toHaveLength(0);
    expect(onOrphanedTenant.calls).toHaveLength(0);
  });

  it("reports nothing when every candidate tenant already has a matching state row", async () => {
    const tenants = [
      makeTenant("tenant-a", new Date("2026-08-01T00:00:00.000Z")),
      makeTenant("tenant-b", new Date("2026-08-02T00:00:00.000Z")),
    ];
    const onOrphanedTenant = fakeOnOrphanedTenant();
    const job = new TenantEntitlementReconciliation({
      tenantLister: fakeTenantLister(tenants),
      tenantStateAuditor: fakeTenantStateAuditor(new Set(["tenant-a", "tenant-b"])),
      clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
      onOrphanedTenant: onOrphanedTenant.fn,
      minAgeMs: MIN_AGE_MS,
    });

    await job.run();

    expect(onOrphanedTenant.calls).toHaveLength(0);
  });

  it("reports exactly the one candidate missing a state row, with its summary and a non-empty age bucket", async () => {
    const orphan = makeTenant("tenant-orphan", new Date("2026-08-01T00:00:00.000Z"));
    const covered = makeTenant("tenant-covered", new Date("2026-08-02T00:00:00.000Z"));
    const onOrphanedTenant = fakeOnOrphanedTenant();
    const job = new TenantEntitlementReconciliation({
      tenantLister: fakeTenantLister([covered, orphan]),
      tenantStateAuditor: fakeTenantStateAuditor(new Set(["tenant-covered"])),
      clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
      onOrphanedTenant: onOrphanedTenant.fn,
      minAgeMs: MIN_AGE_MS,
    });

    await job.run();

    expect(onOrphanedTenant.calls).toHaveLength(1);
    expect(onOrphanedTenant.calls[0]?.tenant).toEqual(orphan);
    expect(typeof onOrphanedTenant.calls[0]?.ageBucket).toBe("string");
    expect(onOrphanedTenant.calls[0]?.ageBucket.length).toBeGreaterThan(0);
  });

  it("calls listCreatedBefore with a cutoff exactly minAgeMs before the clock's now()", async () => {
    const now = new Date("2026-08-04T12:00:00.000Z");
    const minAgeMs = 90 * 60 * 1000; // 90 minutes, chosen to differ from the 1h default
    const tenantLister = fakeTenantLister([]);
    const job = new TenantEntitlementReconciliation({
      tenantLister,
      tenantStateAuditor: fakeTenantStateAuditor(new Set()),
      clock: { now: () => now },
      onOrphanedTenant: fakeOnOrphanedTenant().fn,
      minAgeMs,
    });

    await job.run();

    expect(tenantLister.cutoffsSeen).toEqual([new Date(now.getTime() - minAgeMs)]);
  });

  // ageBucketFor is private (rule-testing rule 4 — no reaching into
  // internals); each case below drives it only through the public run()
  // path and observes the bucket string onOrphanedTenant actually receives.
  // The previous test only asserted "a non-empty string" — these pin the
  // exact boundaries (`< ONE_DAY_MS`, `< SEVEN_DAYS_MS`, both strict) the
  // header comment documents.
  describe("age bucket boundaries", () => {
    const NOW = new Date("2026-08-04T12:00:00.000Z");
    const ONE_HOUR_MS = 60 * 60 * 1000;
    const ONE_DAY_MS = 24 * ONE_HOUR_MS;
    const SEVEN_DAYS_MS = 7 * ONE_DAY_MS;

    async function bucketForAge(ageMs: number): Promise<string | undefined> {
      const tenant = makeTenant("tenant-orphan", new Date(NOW.getTime() - ageMs));
      const onOrphanedTenant = fakeOnOrphanedTenant();
      const job = new TenantEntitlementReconciliation({
        tenantLister: fakeTenantLister([tenant]),
        tenantStateAuditor: fakeTenantStateAuditor(new Set()),
        clock: { now: () => NOW },
        onOrphanedTenant: onOrphanedTenant.fn,
        minAgeMs: MIN_AGE_MS,
      });

      await job.run();

      return onOrphanedTenant.calls[0]?.ageBucket;
    }

    it("buckets an age just under one day as 1h-1d", async () => {
      await expect(bucketForAge(ONE_DAY_MS - 1)).resolves.toBe("1h-1d");
    });

    it("buckets an age of exactly one day as 1d-7d — the ONE_DAY_MS boundary is exclusive", async () => {
      await expect(bucketForAge(ONE_DAY_MS)).resolves.toBe("1d-7d");
    });

    it("buckets an age of three days as 1d-7d", async () => {
      await expect(bucketForAge(3 * ONE_DAY_MS)).resolves.toBe("1d-7d");
    });

    it("buckets an age of exactly seven days as 7d+ — the SEVEN_DAYS_MS boundary is exclusive", async () => {
      await expect(bucketForAge(SEVEN_DAYS_MS)).resolves.toBe("7d+");
    });

    it("buckets an age well past seven days as 7d+", async () => {
      await expect(bucketForAge(30 * ONE_DAY_MS)).resolves.toBe("7d+");
    });
  });

  it("calls listTenantIdsWithState with exactly the full list of candidate tenant IDs", async () => {
    const tenants = [
      makeTenant("tenant-1", new Date("2026-08-01T00:00:00.000Z")),
      makeTenant("tenant-2", new Date("2026-08-02T00:00:00.000Z")),
      makeTenant("tenant-3", new Date("2026-08-03T00:00:00.000Z")),
    ];
    const tenantStateAuditor = fakeTenantStateAuditor(new Set());
    const job = new TenantEntitlementReconciliation({
      tenantLister: fakeTenantLister(tenants),
      tenantStateAuditor,
      clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
      onOrphanedTenant: fakeOnOrphanedTenant().fn,
      minAgeMs: MIN_AGE_MS,
    });

    await job.run();

    expect(tenantStateAuditor.callsSeen).toEqual([["tenant-1", "tenant-2", "tenant-3"]]);
  });
});
