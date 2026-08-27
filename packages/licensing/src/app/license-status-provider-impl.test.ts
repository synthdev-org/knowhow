// Unit tests for LicenseStatusProviderImpl (rule-testing rule 4 — LicenseSource
// and Clock both faked). Confirms it is a thin, mode-agnostic pass-through
// to deriveLicenseStatus, and that a thrown LicenseSource error propagates
// unchanged (architecture rule 12 — callers must see real port failures).

import { describe, expect, it } from "vitest";

import type { Clock } from "../domain/clock.js";
import type { LicenseSource, RawEntitlement } from "../domain/raw-entitlement.js";
import type { PersistedTenantState, TenantLicenseStore } from "../domain/tenant-license-store.js";
import { LicenseStatusProviderImpl } from "./license-status-provider-impl.js";
import { ManagedTenantSource } from "./managed-tenant-source.js";
import { SelfHostedTokenSource } from "./self-hosted-token-source.js";

function fakeClock(now: Date): Clock {
  return { now: () => now };
}

function fakeLicenseSource(resolve: (tenantId: string) => Promise<RawEntitlement>): LicenseSource {
  return { resolve };
}

describe("LicenseStatusProviderImpl.getStatus", () => {
  const now = new Date("2026-03-01T00:00:00Z");

  it("derives 'valid' for a RawEntitlement with no notValidSince", async () => {
    const provider = new LicenseStatusProviderImpl({
      licenseSource: fakeLicenseSource(async () => ({ notValidSince: null, notValidReason: null })),
      clock: fakeClock(now),
    });

    await expect(provider.getStatus("tenant-a")).resolves.toEqual({ state: "valid" });
  });

  it("derives 'warning' for a RawEntitlement within the 30-day window", async () => {
    const provider = new LicenseStatusProviderImpl({
      licenseSource: fakeLicenseSource(async () => ({
        notValidSince: new Date("2026-02-25T00:00:00Z"),
        notValidReason: "subscription_lapsed",
      })),
      clock: fakeClock(now),
    });

    const status = await provider.getStatus("tenant-a");
    expect(status.state).toBe("warning");
  });

  it("derives 'disabled' for a RawEntitlement past the 30-day window", async () => {
    const provider = new LicenseStatusProviderImpl({
      licenseSource: fakeLicenseSource(async () => ({
        notValidSince: new Date("2026-01-01T00:00:00Z"),
        notValidReason: "suspended",
      })),
      clock: fakeClock(now),
    });

    const status = await provider.getStatus("tenant-a");
    expect(status.state).toBe("disabled");
  });

  it("honors the highestObservedAt watermark instead of a rolled-back system clock", async () => {
    // A deployment whose watermark has already observed 2026-03-01 (e.g. from
    // a prior boot) but whose system clock has since been rolled back to
    // 2026-01-15 — the clock-rollback attack the watermark exists to defeat
    // (domain/effective-now.ts). Without honoring the watermark, "now" would
    // read as 2026-01-15, which is before notValidSince, deriving 'valid'.
    const rolledBackNow = new Date("2026-01-15T00:00:00Z");
    const provider = new LicenseStatusProviderImpl({
      licenseSource: fakeLicenseSource(async () => ({
        notValidSince: new Date("2026-01-01T00:00:00Z"),
        notValidReason: "expired",
        highestObservedAt: new Date("2026-03-01T00:00:00Z"),
      })),
      clock: fakeClock(rolledBackNow),
    });

    const status = await provider.getStatus("tenant-a");
    expect(status.state).toBe("disabled");
  });

  it("propagates a thrown LicenseSource error unchanged, never swallowing it", async () => {
    const provider = new LicenseStatusProviderImpl({
      licenseSource: fakeLicenseSource(async () => {
        throw new Error("licenseSource unavailable");
      }),
      clock: fakeClock(now),
    });

    await expect(provider.getStatus("tenant-a")).rejects.toThrow("licenseSource unavailable");
  });
});

// --- Structural reuse proof (docs/plans/plan-deliver-licensing.md §8.2/§2.9,
// task #9). The tests above fake `LicenseSource` generically, which shows
// LicenseStatusProviderImpl works against SOME LicenseSource but not that it
// works against BOTH REAL ones. This block runs one identical assertion table
// through the SAME provider class wired to each of licensing/'s two real
// LicenseSource implementations in turn — the negative claim it exists to
// pin is that no separate managed-mode provider (or mode branch inside this
// one) exists anywhere: the only thing that differs between the two runs is
// which object was passed to the constructor.

/** Minimal fake of the one `TenantLicenseStore` method ManagedTenantSource
 * calls. No Postgres — the point here is structural (which class is wired),
 * not adapter behavior, which its own integration suite already covers
 * (rule-testing rule 7). */
function fakeTenantLicenseStore(persisted: PersistedTenantState | null): TenantLicenseStore {
  return {
    read: async () => persisted,
    write: async () => {
      throw new Error("write must not be called on a read-only status path");
    },
  };
}

describe("LicenseStatusProviderImpl is LicenseSource-implementation-agnostic (one provider, both modes)", () => {
  const now = new Date("2026-03-01T00:00:00Z");

  // `raw` is typed as the MANAGED store's row shape (a narrower
  // `notValidReason` union than `RawEntitlement`'s) precisely so the same
  // fixture can be fed to both sources: every managed reason is also a valid
  // RawEntitlement reason, so this is the intersection both accept.
  const cases: Array<{ name: string; raw: PersistedTenantState; expectedState: string }> = [
    { name: "valid — no notValidSince", raw: { notValidSince: null, notValidReason: null }, expectedState: "valid" },
    {
      name: "warning — inside the 30-day window",
      raw: { notValidSince: new Date("2026-02-25T00:00:00Z"), notValidReason: "trial_expired" },
      expectedState: "warning",
    },
    {
      name: "disabled — past the 30-day window",
      raw: { notValidSince: new Date("2026-01-01T00:00:00Z"), notValidReason: "trial_expired" },
      expectedState: "disabled",
    },
  ];

  /** The two REAL LicenseSource implementations, each carrying the same
   * RawEntitlement by its own native route: self-hosted through
   * RefreshLicenseState's in-memory cache, managed through a
   * TenantLicenseStore row. */
  const sources: Array<{ name: string; build: (raw: PersistedTenantState) => LicenseSource }> = [
    {
      name: "SelfHostedTokenSource (real)",
      build: (raw) => new SelfHostedTokenSource({ getCachedRawEntitlement: () => raw }),
    },
    {
      name: "ManagedTenantSource (real)",
      build: (raw) =>
        new ManagedTenantSource({
          // `null` (no row at all) is managed mode's own encoding of "valid"
          // — Decision 4's asymmetric default — so the valid case must go in
          // as a missing row, not as a row full of nulls.
          tenantLicenseStore: fakeTenantLicenseStore(raw.notValidSince === null ? null : raw),
          clock: fakeClock(now),
          cacheTtlMs: 60_000,
          staleOnErrorMs: 300_000,
        }),
    },
  ];

  for (const source of sources) {
    for (const testCase of cases) {
      it(`derives '${testCase.expectedState}' via ${source.name} — ${testCase.name}`, async () => {
        const provider = new LicenseStatusProviderImpl({
          licenseSource: source.build(testCase.raw),
          clock: fakeClock(now),
        });

        const status = await provider.getStatus("tenant-a");

        expect(status.state).toBe(testCase.expectedState);
        if (status.state !== "valid") {
          expect(status.notValidSince).toEqual(testCase.raw.notValidSince);
          expect(status.reason).toBe(testCase.raw.notValidReason);
        }
      });
    }
  }

  it("propagates a real ManagedTenantSource read failure unchanged, exactly as the generic-fake case does", async () => {
    // Same "never swallowed" contract as the generic fake's error test above,
    // but through the real managed class's own catch/rethrow path (no cached
    // value exists yet, so its staleness bound cannot absorb the failure).
    const provider = new LicenseStatusProviderImpl({
      licenseSource: new ManagedTenantSource({
        tenantLicenseStore: {
          read: async () => {
            throw new Error("tenant store unavailable");
          },
          write: async () => undefined,
        },
        clock: fakeClock(now),
        cacheTtlMs: 60_000,
        staleOnErrorMs: 300_000,
      }),
      clock: fakeClock(now),
    });

    await expect(provider.getStatus("tenant-a")).rejects.toThrow("tenant store unavailable");
  });
});
