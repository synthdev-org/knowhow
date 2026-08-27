// Decision 1's 2026-08-04 clock-rollback watermark: effective "now" for both
// Decision 1's offline expiry check and Decision 3's derivation is
// `max(system_clock_now(), highest_observed_at)`, never the raw system
// clock — defeats casual clock rollback (the residual combined
// clock-rollback-plus-DB-tampering case is accepted risk, see the spec).

export function effectiveNow(systemClockNow: Date, highestObservedAt: Date): Date {
  return systemClockNow.getTime() > highestObservedAt.getTime() ? systemClockNow : highestObservedAt;
}
