// Unit majority for ManagedTenantSource (rule-testing rule 1/4 — new logic,
// faked TenantLicenseStore + Clock at the port boundary, no real Postgres).
// Covers spec-licensing.md Decision 4's 2026-08-04 outage-handling
// amendment end to end — see managed-tenant-source.ts's header comment for
// the normative text this suite proves.

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Clock } from "../domain/clock.js";
import { RlsTenantMismatchError } from "../domain/errors.js";
import type { PersistedTenantState, TenantLicenseStore } from "../domain/tenant-license-store.js";
import { ManagedTenantSource } from "./managed-tenant-source.js";

function fakeClock(startMs: number): Clock & { advanceMs: (ms: number) => void } {
  let current = startMs;
  return {
    now: () => new Date(current),
    advanceMs: (ms: number) => {
      current += ms;
    },
  };
}

function countingStore(read: (tenantId: string) => Promise<PersistedTenantState | null>) {
  const state = { callCount: 0 };
  const store: TenantLicenseStore = {
    read: async (tenantId: string) => {
      state.callCount += 1;
      return read(tenantId);
    },
    write: async () => {
      throw new Error("write() is not exercised by ManagedTenantSource");
    },
  };
  return { store, callState: state };
}

describe("ManagedTenantSource.resolve", () => {
  it("maps a 'no row' read to the valid RawEntitlement (Decision 4's asymmetric default)", async () => {
    const { store } = countingStore(async () => null);
    const source = new ManagedTenantSource({
      tenantLicenseStore: store,
      clock: fakeClock(0),
      cacheTtlMs: 60_000,
      staleOnErrorMs: 86_400_000,
    });

    await expect(source.resolve("tenant-a")).resolves.toEqual({ notValidSince: null, notValidReason: null });
  });

  it("maps a persisted row's fields through to RawEntitlement unchanged", async () => {
    const notValidSince = new Date("2026-05-01T00:00:00.000Z");
    const { store } = countingStore(async () => ({ notValidSince, notValidReason: "suspended" }));
    const source = new ManagedTenantSource({
      tenantLicenseStore: store,
      clock: fakeClock(0),
      cacheTtlMs: 60_000,
      staleOnErrorMs: 86_400_000,
    });

    await expect(source.resolve("tenant-a")).resolves.toEqual({ notValidSince, notValidReason: "suspended" });
  });

  it("serves the TTL-fresh cached value on a second call without hitting the store again", async () => {
    const { store, callState } = countingStore(async () => null);
    const clock = fakeClock(0);
    const source = new ManagedTenantSource({
      tenantLicenseStore: store,
      clock,
      cacheTtlMs: 60_000,
      staleOnErrorMs: 86_400_000,
    });

    await source.resolve("tenant-a");
    clock.advanceMs(30_000); // still within cacheTtlMs
    await source.resolve("tenant-a");

    expect(callState.callCount).toBe(1);
  });

  it("hits the store again once cacheTtlMs has elapsed", async () => {
    const { store, callState } = countingStore(async () => null);
    const clock = fakeClock(0);
    const source = new ManagedTenantSource({
      tenantLicenseStore: store,
      clock,
      cacheTtlMs: 60_000,
      staleOnErrorMs: 86_400_000,
    });

    await source.resolve("tenant-a");
    clock.advanceMs(60_001); // past cacheTtlMs
    await source.resolve("tenant-a");

    expect(callState.callCount).toBe(2);
  });

  it("rethrows RlsTenantMismatchError immediately, even with a fresh valid cache entry present", async () => {
    let calls = 0;
    const store: TenantLicenseStore = {
      read: async () => {
        calls += 1;
        if (calls === 1) {
          return null;
        }
        throw new RlsTenantMismatchError("tenant-a", "tenant-b");
      },
      write: async () => {
        throw new Error("unused");
      },
    };
    const clock = fakeClock(0);
    const source = new ManagedTenantSource({
      tenantLicenseStore: store,
      clock,
      cacheTtlMs: 60_000,
      staleOnErrorMs: 86_400_000,
    });

    await source.resolve("tenant-a"); // seeds a fresh cache entry
    // Force past cacheTtlMs so the next call actually reaches the store
    // again rather than being served straight from the fresh cache.
    clock.advanceMs(60_001);

    await expect(source.resolve("tenant-a")).rejects.toBeInstanceOf(RlsTenantMismatchError);
  });

  it("THE KEY PROPERTY: keeps serving the last good cached value across repeated ordinary read failures, then rethrows once staleOnErrorMs is exceeded", async () => {
    const goodValue: PersistedTenantState = {
      notValidSince: new Date("2026-01-01T00:00:00.000Z"),
      notValidReason: "trial_expired",
    };
    let succeedOnce = true;
    const failure = new Error("connection reset");
    const store: TenantLicenseStore = {
      read: async () => {
        if (succeedOnce) {
          succeedOnce = false;
          return goodValue;
        }
        throw failure;
      },
      write: async () => {
        throw new Error("unused");
      },
    };
    const clock = fakeClock(0);
    const cacheTtlMs = 1_000;
    const staleOnErrorMs = 10_000;
    const source = new ManagedTenantSource({
      tenantLicenseStore: store,
      clock,
      cacheTtlMs,
      staleOnErrorMs,
    });

    const expected = { notValidSince: goodValue.notValidSince, notValidReason: goodValue.notValidReason };
    await expect(source.resolve("tenant-a")).resolves.toEqual(expected);

    // Repeated failures, each forced past cacheTtlMs so the store is
    // actually re-hit, but staying under staleOnErrorMs (measured from the
    // one successful read above).
    clock.advanceMs(cacheTtlMs + 1); // t=1001
    await expect(source.resolve("tenant-a")).resolves.toEqual(expected);
    clock.advanceMs(cacheTtlMs + 1); // t=2003
    await expect(source.resolve("tenant-a")).resolves.toEqual(expected);
    clock.advanceMs(cacheTtlMs + 1); // t=3005 — still well under staleOnErrorMs=10000
    await expect(source.resolve("tenant-a")).resolves.toEqual(expected);

    // Now push past staleOnErrorMs measured from the last success (t=0).
    clock.advanceMs(staleOnErrorMs); // t well past 10000 since last success

    await expect(source.resolve("tenant-a")).rejects.toThrow(failure);
  });

  describe("observability: distinct console.warn on each stale-path branch (P2.4)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("logs entering the stale-serving path, distinctly from the staleness-bound-exceeded path", async () => {
      const goodValue: PersistedTenantState = {
        notValidSince: new Date("2026-01-01T00:00:00.000Z"),
        notValidReason: "trial_expired",
      };
      let succeedOnce = true;
      const failure = new Error("connection reset");
      const store: TenantLicenseStore = {
        read: async () => {
          if (succeedOnce) {
            succeedOnce = false;
            return goodValue;
          }
          throw failure;
        },
        write: async () => {
          throw new Error("unused");
        },
      };
      const clock = fakeClock(0);
      const cacheTtlMs = 1_000;
      const staleOnErrorMs = 10_000;
      const source = new ManagedTenantSource({ tenantLicenseStore: store, clock, cacheTtlMs, staleOnErrorMs });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      await source.resolve("tenant-a"); // seeds the one successful read
      expect(warnSpy).not.toHaveBeenCalled();

      clock.advanceMs(cacheTtlMs + 1);
      await source.resolve("tenant-a"); // enters the stale-serving path
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain("serving stale cached entitlement");

      clock.advanceMs(staleOnErrorMs); // now exceeds the staleness bound
      await expect(source.resolve("tenant-a")).rejects.toThrow(failure);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      const secondMessage = warnSpy.mock.calls[1]?.[0];
      expect(secondMessage).toContain("exceeded the staleness bound");
      expect(secondMessage).not.toEqual(warnSpy.mock.calls[0]?.[0]);
    });
  });

  it("caches two different tenant ids independently, never cross-contaminating values", async () => {
    const reads: Record<string, PersistedTenantState | null> = {
      "tenant-a": { notValidSince: new Date("2026-01-01T00:00:00.000Z"), notValidReason: "suspended" },
      "tenant-b": null,
    };
    const calls: string[] = [];
    const store: TenantLicenseStore = {
      read: async (tenantId: string) => {
        calls.push(tenantId);
        return reads[tenantId] ?? null;
      },
      write: async () => {
        throw new Error("unused");
      },
    };
    const source = new ManagedTenantSource({
      tenantLicenseStore: store,
      clock: fakeClock(0),
      cacheTtlMs: 60_000,
      staleOnErrorMs: 86_400_000,
    });

    const resultA = await source.resolve("tenant-a");
    const resultB = await source.resolve("tenant-b");

    expect(resultA).toEqual({ notValidSince: reads["tenant-a"]!.notValidSince, notValidReason: "suspended" });
    expect(resultB).toEqual({ notValidSince: null, notValidReason: null });
    expect(calls).toEqual(["tenant-a", "tenant-b"]);

    // Re-resolving both within TTL serves each tenant's own cached value,
    // not the other's, and does not trigger any further store reads.
    const resultA2 = await source.resolve("tenant-a");
    const resultB2 = await source.resolve("tenant-b");
    expect(resultA2).toEqual(resultA);
    expect(resultB2).toEqual(resultB);
    expect(calls).toEqual(["tenant-a", "tenant-b"]);
  });

  // The suite above starts every fake clock at t=0, so `fetchedAt`/
  // `lastSuccessAt` are always 0 too — that makes `now - entry.time` and
  // `now + entry.time` compute to the SAME value, which lets an
  // ArithmeticOperator mutant (- flipped to +) hide behind these tests.
  // These cases start the clock at a large nonzero timestamp so the two
  // diverge, and pin the boundary comparisons (`<`, not `<=`) exactly.
  describe("TTL/staleness boundaries (nonzero clock baseline)", () => {
    const BASE_MS = 1_700_000_000_000; // an arbitrary real-world-scale epoch ms

    it("still serves the cache well within cacheTtlMs when fetchedAt is a large nonzero timestamp", async () => {
      const { store, callState } = countingStore(async () => null);
      const clock = fakeClock(BASE_MS);
      const cacheTtlMs = 60_000;
      const source = new ManagedTenantSource({
        tenantLicenseStore: store,
        clock,
        cacheTtlMs,
        staleOnErrorMs: 86_400_000,
      });

      await source.resolve("tenant-a");
      clock.advanceMs(cacheTtlMs / 2); // well within TTL
      await source.resolve("tenant-a");

      expect(callState.callCount).toBe(1);
    });

    it("re-fetches once the elapsed time reaches cacheTtlMs exactly — the boundary is exclusive", async () => {
      const { store, callState } = countingStore(async () => null);
      const clock = fakeClock(BASE_MS);
      const cacheTtlMs = 60_000;
      const source = new ManagedTenantSource({
        tenantLicenseStore: store,
        clock,
        cacheTtlMs,
        staleOnErrorMs: 86_400_000,
      });

      await source.resolve("tenant-a");
      clock.advanceMs(cacheTtlMs); // exactly at the TTL boundary
      await source.resolve("tenant-a");

      expect(callState.callCount).toBe(2);
    });

    it("still serves the stale cached value well within staleOnErrorMs of the last success, with a nonzero lastSuccessAt", async () => {
      const goodValue: PersistedTenantState = { notValidSince: null, notValidReason: null };
      let succeedOnce = true;
      const failure = new Error("connection reset");
      const store: TenantLicenseStore = {
        read: async () => {
          if (succeedOnce) {
            succeedOnce = false;
            return goodValue;
          }
          throw failure;
        },
        write: async () => {
          throw new Error("unused");
        },
      };
      const clock = fakeClock(BASE_MS);
      const cacheTtlMs = 1_000;
      const staleOnErrorMs = 10_000;
      const source = new ManagedTenantSource({ tenantLicenseStore: store, clock, cacheTtlMs, staleOnErrorMs });

      await expect(source.resolve("tenant-a")).resolves.toEqual({ notValidSince: null, notValidReason: null });
      clock.advanceMs(cacheTtlMs + 1); // past cacheTtlMs, well within staleOnErrorMs of the success
      await expect(source.resolve("tenant-a")).resolves.toEqual({ notValidSince: null, notValidReason: null });
    });

    it("rethrows once the elapsed time since the last success reaches staleOnErrorMs exactly — the boundary is exclusive", async () => {
      const goodValue: PersistedTenantState = { notValidSince: null, notValidReason: null };
      let succeedOnce = true;
      const failure = new Error("connection reset");
      const store: TenantLicenseStore = {
        read: async () => {
          if (succeedOnce) {
            succeedOnce = false;
            return goodValue;
          }
          throw failure;
        },
        write: async () => {
          throw new Error("unused");
        },
      };
      const clock = fakeClock(BASE_MS);
      const cacheTtlMs = 1_000;
      const staleOnErrorMs = 10_000;
      const source = new ManagedTenantSource({ tenantLicenseStore: store, clock, cacheTtlMs, staleOnErrorMs });

      await source.resolve("tenant-a"); // seeds the one successful read
      clock.advanceMs(staleOnErrorMs); // exactly at the staleness boundary, forces a re-fetch too (past cacheTtlMs)

      await expect(source.resolve("tenant-a")).rejects.toThrow(failure);
    });

    it("sweep evicts a truly-stale entry at exactly staleOnErrorMs while leaving a still-fresh one in the same pass", async () => {
      const staleOnErrorMs = 10_000;
      const reads: Record<string, PersistedTenantState | null> = { "tenant-old": null, "tenant-new": null };
      const store: TenantLicenseStore = {
        read: async (tenantId: string) => reads[tenantId] ?? null,
        write: async () => {
          throw new Error("unused");
        },
      };
      const clock = fakeClock(BASE_MS);
      const source = new ManagedTenantSource({
        tenantLicenseStore: store,
        clock,
        cacheTtlMs: 1,
        staleOnErrorMs,
      });

      await source.resolve("tenant-old"); // lastSuccessAt = BASE_MS
      clock.advanceMs(staleOnErrorMs / 2);
      await source.resolve("tenant-new"); // lastSuccessAt = BASE_MS + staleOnErrorMs/2, also triggers a sweep (throttle window just opened at t=0 on tenant-old's resolve, so this one is still inside it and does nothing yet)
      clock.advanceMs(staleOnErrorMs / 2); // now at BASE_MS + staleOnErrorMs: tenant-old is exactly staleOnErrorMs old, tenant-new is exactly staleOnErrorMs/2 old

      await source.resolve("tenant-new"); // re-fetches (past cacheTtlMs) and triggers the sweep pass that should evict tenant-old only

      const cache = (source as unknown as { cache: Map<string, unknown> }).cache;
      expect(cache.has("tenant-old")).toBe(false);
      expect(cache.has("tenant-new")).toBe(true);
    });
  });

  describe("cache eviction (no unbounded growth across process lifetime)", () => {
    function cacheSizeOf(source: ManagedTenantSource): number {
      return (source as unknown as { cache: Map<string, unknown> }).cache.size;
    }

    it("evicts an entry once it has been untouched for longer than staleOnErrorMs", async () => {
      const { store } = countingStore(async () => null);
      const clock = fakeClock(0);
      const staleOnErrorMs = 10_000;
      const source = new ManagedTenantSource({
        tenantLicenseStore: store,
        clock,
        cacheTtlMs: 1_000,
        staleOnErrorMs,
      });

      await source.resolve("tenant-a");
      expect(cacheSizeOf(source)).toBe(1);

      // A different, still-live tenant keeps getting resolved every call —
      // real churn, not silence — while tenant-a is never touched again
      // (e.g. offboarded), so only a sweep (not a per-lookup eviction on
      // tenant-a's own key) can reclaim it.
      clock.advanceMs(staleOnErrorMs + 1);
      await source.resolve("tenant-b");

      expect(cacheSizeOf(source)).toBe(1); // tenant-a evicted, tenant-b now cached
      const [[remainingId]] = Array.from(
        (source as unknown as { cache: Map<string, unknown> }).cache.entries(),
      );
      expect(remainingId).toBe("tenant-b");
    });

    it("does not evict an entry still within staleOnErrorMs, even across many other tenants' calls", async () => {
      const { store } = countingStore(async () => null);
      const clock = fakeClock(0);
      const source = new ManagedTenantSource({
        tenantLicenseStore: store,
        clock,
        cacheTtlMs: 1_000,
        staleOnErrorMs: 10_000,
      });

      await source.resolve("tenant-a");
      clock.advanceMs(5_000); // well under staleOnErrorMs
      await source.resolve("tenant-b");

      expect(cacheSizeOf(source)).toBe(2);
    });
  });
});
