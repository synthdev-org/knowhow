// Shared `YYYY-MM-DD` day-key <-> UTC-epoch-ms arithmetic (code-review
// finding — LlmUsageScreen.tsx's own `dayKeyToMs`/`msToDayKey`/`addDays` and
// needs-attention.ts's own `dayKeyToUtcMs`/`utcMsToDayKey`/`enumerateDays`
// independently implemented the identical conversion via two different
// parsing strategies that happened to agree today but could silently
// drift). Canonicalized on the manual `Date.UTC` parse: a fixed
// 10-character slice plus explicit year/month/day fields is a more robust
// normalization than routing through `Date.parse` on a `T00:00:00.000Z`-
// suffixed string, whose handling of edge-case inputs is less predictable
// across JS engines (needs-attention.ts's own original rationale, preserved
// here since it's the stricter of the two).
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function dayKeyToMs(dayKey: string): number {
  const year = Number(dayKey.slice(0, 4));
  const month = Number(dayKey.slice(5, 7));
  const day = Number(dayKey.slice(8, 10));
  return Date.UTC(year, month - 1, day);
}

export function msToDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function addDays(dayKey: string, deltaDays: number): string {
  return msToDayKey(dayKeyToMs(dayKey) + deltaDays * MS_PER_DAY);
}

/** Every calendar day in `[fromDayKey, toDayKeyExclusive)` — mirrors
 * `UsageRangeOpts`'s own inclusive-`from`/exclusive-`to` convention. */
export function enumerateDays(fromDayKey: string, toDayKeyExclusive: string): string[] {
  const days: string[] = [];
  const endMs = dayKeyToMs(toDayKeyExclusive);
  for (let cursorMs = dayKeyToMs(fromDayKey); cursorMs < endMs; cursorMs += MS_PER_DAY) {
    days.push(msToDayKey(cursorMs));
  }
  return days;
}
