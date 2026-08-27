// `LicenseSource` implementation for managed mode (spec-licensing.md
// Decision 4, 2026-08-04 outage-handling amendment — quoted in full below,
// this is the normative text this class implements):
//
// "an ordinary Postgres read failure is not the same as the RLS-mismatch
// hard error above... ManagedTenantSource caches the last
// successfully-read RawEntitlement per tenant..., and on any read failure
// that is NOT the RLS-mismatch hard error, serves that cached value instead
// of propagating the failure, bounded by a new
// LICENSING_STATUS_STALE_ON_ERROR_MS... Once a tenant's cached value is
// older than that bound with no successful refresh, resolve rethrows rather
// than serving indefinitely-stale data... handled by the same fourth gate
// branch as the RLS-mismatch case."
//
// `cacheTtlMs`/`staleOnErrorMs` are both composition-root-injected
// millisecond constants (LICENSING_STATUS_CACHE_TTL_MS /
// LICENSING_STATUS_STALE_ON_ERROR_MS) — this class does not hardcode
// defaults, that's the composition root's job.

import type { Clock } from "../domain/clock.js";
import { RlsTenantMismatchError } from "../domain/errors.js";
import type { LicenseSource, RawEntitlement } from "../domain/raw-entitlement.js";
import type { PersistedTenantState, TenantLicenseStore } from "../domain/tenant-license-store.js";

interface CacheEntry {
  value: RawEntitlement;
  /** When this value was last read directly off a SUCCESSFUL
   * `store.read()` — used for the `cacheTtlMs` TTL-fresh-serve check. Only
   * ever set on a success; see resolve()'s catch block for why a
   * stale-served response deliberately does not bump this. */
  fetchedAt: Date;
  /** Same instant as `fetchedAt` (both are only ever set together, on a
   * successful read) — kept as a separate field because it is the correct
   * name for what the `staleOnErrorMs` bound actually measures against:
   * time since the last SUCCESS, not time since the last serve. */
  lastSuccessAt: Date;
}

function toRawEntitlement(persisted: PersistedTenantState | null): RawEntitlement {
  // Decision 4's "no row = valid" asymmetric default (vs. self-hosted's
  // `not_installed`) — a tenant with no licensing.tenant_state row at all
  // has never been marked not-valid.
  if (persisted === null) {
    return { notValidSince: null, notValidReason: null };
  }
  return { notValidSince: persisted.notValidSince, notValidReason: persisted.notValidReason };
}

export class ManagedTenantSource implements LicenseSource {
  private readonly cache = new Map<string, CacheEntry>();
  /** Last time `sweepExpiredEntries` ran — `null` until the first call. Not
   * itself part of the port's Decision-4-mandated behavior; purely so this
   * long-lived singleton's cache doesn't grow one entry per distinct tenant
   * ID ever resolved for the whole process lifetime (real tenant churn
   * means some of those tenants are since offboarded and will never be
   * resolved again, so a per-lookup-only eviction would never reclaim
   * them). */
  private lastSweepAt: Date | null = null;

  constructor(
    private readonly deps: {
      tenantLicenseStore: TenantLicenseStore;
      clock: Clock;
      cacheTtlMs: number;
      staleOnErrorMs: number;
    },
  ) {}

  /**
   * Drops any cache entry whose last successful read is older than
   * `staleOnErrorMs` — the same bound `resolve()`'s catch block already uses
   * to decide "too stale to serve". An entry past that bound can never be
   * served again by EITHER path (TTL-fresh or stale-on-error), so it is
   * provably dead weight, not merely idle. Throttled to run at most once
   * per `staleOnErrorMs` window (piggybacked on an ordinary `resolve()`
   * call rather than a dedicated timer, keeping this class free of any
   * scheduling concern of its own) — an O(cache size) full-map scan is
   * cheap at that cadence (days, per spec-licensing.md's "same order of
   * magnitude as the phone-home interval" sizing), and a swept entry can
   * linger at most one extra sweep interval past going stale, which is an
   * acceptable bound, not unbounded growth.
   */
  private sweepExpiredEntries(now: Date): void {
    if (this.lastSweepAt !== null && now.getTime() - this.lastSweepAt.getTime() < this.deps.staleOnErrorMs) {
      return;
    }
    this.lastSweepAt = now;
    for (const [tenantId, entry] of this.cache) {
      if (now.getTime() - entry.lastSuccessAt.getTime() >= this.deps.staleOnErrorMs) {
        this.cache.delete(tenantId);
      }
    }
  }

  async resolve(tenantId: string): Promise<RawEntitlement> {
    const now = this.deps.clock.now();
    this.sweepExpiredEntries(now);
    const entry = this.cache.get(tenantId);

    if (entry && now.getTime() - entry.fetchedAt.getTime() < this.deps.cacheTtlMs) {
      return entry.value;
    }

    try {
      const persisted = await this.deps.tenantLicenseStore.read(tenantId);
      const value = toRawEntitlement(persisted);
      this.cache.set(tenantId, { value, fetchedAt: now, lastSuccessAt: now });
      return value;
    } catch (error) {
      // A config bug (tenant isolation itself may be broken) must always
      // surface — never absorbed by the stale-on-error cache, regardless of
      // how fresh/stale any existing cache entry is.
      if (error instanceof RlsTenantMismatchError) {
        throw error;
      }

      // An ordinary connectivity/timeout failure — serve the last known-good
      // value if it's still within the staleness bound, per the
      // 2026-08-04 amendment quoted above. Deliberately does NOT update
      // `fetchedAt`/the cache entry here: leaving `fetchedAt` at its last
      // successful-read time means the NEXT call is still TTL-stale too, so
      // it keeps retrying the store on every call rather than silently
      // riding out the whole `staleOnErrorMs` window on one lucky serve —
      // a transient blip should self-heal on the very next successful read.
      if (entry && now.getTime() - entry.lastSuccessAt.getTime() < this.deps.staleOnErrorMs) {
        // Distinct log line per spec-licensing.md's Observability section
        // ("a distinct log/metric on entering the stale-serving path").
        console.warn(
          `[licensing] ManagedTenantSource: serving stale cached entitlement for tenant ${tenantId} after a read failure`,
          error,
        );
        return entry.value;
      }

      // No cache entry yet, or the cached value has exceeded the staleness
      // bound with no successful refresh since — rethrow the ORIGINAL error
      // unchanged (never wrapped/swallowed) so an `instanceof` check on the
      // caller side still works, per the fourth gate branch this and the
      // RLS-mismatch case share.
      console.warn(
        `[licensing] ManagedTenantSource: read failure for tenant ${tenantId} exceeded the staleness bound, rethrowing`,
        error,
      );
      throw error;
    }
  }
}
