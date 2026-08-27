// Decision 3's valid -> warning -> disabled derivation (spec-licensing.md).
// Pure: a `RawEntitlement` and a clock reading in, `LicenseStatus` out — no
// port, no I/O, reused unmodified by both `LicenseSource` implementations
// (Decision 4) via `LicenseStatusProviderImpl`.

import type { LicenseStatus } from "./license-status.js";
import type { RawEntitlement } from "./raw-entitlement.js";

/** Decision 3: "0 <= now - notValidSince < 30 days: warning." */
export const WARNING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * - `notValidSince` is `NULL`, or later than `now`: `valid` (also covers a
 *   scheduled-future trial expiry, Decision 5 — "valid until this date, then
 *   the ordinary warning clock starts").
 * - `0 <= now - notValidSince < 30 days`: `warning`.
 * - `now - notValidSince >= 30 days`: `disabled`.
 */
export function deriveLicenseStatus(raw: RawEntitlement, now: Date): LicenseStatus {
  if (raw.notValidSince === null || raw.notValidSince.getTime() > now.getTime()) {
    return { state: "valid" };
  }

  // Every write path pairs notValidSince with a reason (Decision 3); a null
  // reason alongside a past-or-present notValidSince cannot happen through
  // this module's own writers — a migration bug, partial write, or direct DB
  // edit is the only way to produce it. Fail CLOSED, not open: skip the
  // 30-day warning grace entirely (we can't trust the record enough to time
  // a grace period off it) and report it as its own distinct reason rather
  // than silently granting unconditional access.
  if (raw.notValidReason === null) {
    return { state: "disabled", reason: "data_integrity_error", notValidSince: raw.notValidSince };
  }

  const elapsedMs = now.getTime() - raw.notValidSince.getTime();
  if (elapsedMs < WARNING_WINDOW_MS) {
    return {
      state: "warning",
      reason: raw.notValidReason,
      notValidSince: raw.notValidSince,
      disablesAt: new Date(raw.notValidSince.getTime() + WARNING_WINDOW_MS),
    };
  }

  return { state: "disabled", reason: raw.notValidReason, notValidSince: raw.notValidSince };
}
