// docs/specs/spec-llm-usage-dashboard.md Decision 5's "needs attention"
// signals — the SINGLE source of truth for both, imported by
// `LlmUsageScreen` (Assumption A2, docs/plans/plan-llm-usage-dashboard.md
// WP3). Mirrors `screens/connectors/connector-health-rules.ts`'s own
// extraction rationale: a pure predicate/formula module, no I/O, so a
// future revision to Decision 5's definition has exactly one place to
// change and one place to test — even though (unlike connector-health's
// already-settled rules) the spike formula here is itself flagged
// "assumption pending validation" against real usage data
// (spec-llm-usage-dashboard.md "Open items for validation").
//
// Both functions operate ONLY on `UsageSummaryRowDto[]` already fetched for
// the time-series chart (`GET /llm-usage/summary?groupBy=day`) — no new
// read path (Decision 5's own "computed from data already fetched"
// principle). `LlmUsageScreen` issues two independent requests for this —
// the visible range, and a second one for the 7 calendar days before it
// (purely for the spike baseline — Decision 5's own "never rendered as its
// own row" note; kept as a separate request rather than one extended-range
// request so neither ever exceeds the server's 90-day cap, code-review
// finding) — concatenates both responses' rows, and passes that FULL
// combined row set to `computeSpikeFlags` (which needs the trailing days)
// while trimming to just the visible range before calling
// `computeErrorCount` (which must not double-count the extra trailing days
// as part of the selected range's error total).

import type { UsageSummaryRowDto } from "@knowhow/accounts/http-contract";

import { dayKeyToMs as dayKeyToUtcMs, enumerateDays, MS_PER_DAY, msToDayKey as utcMsToDayKey } from "../../lib/day-key.js";

/** Exported so `LlmUsageScreen` can size its own baseline fetch (how many
 * extra days before the visible range to request) to exactly this many days
 * — the two were previously two independently-maintained constants that
 * happened to both be 7 (code-review finding): tuning this value (still
 * flagged "assumption pending validation" against real usage data) without
 * updating the fetch size would silently truncate the trailing window for
 * the initial days of the visible range, with no type error or test
 * failure to surface it. */
export const TRAILING_WINDOW_DAYS = 7;
const SPIKE_MULTIPLIER = 2;

/** `UsageSummaryRowDto.groupKey` for a `groupBy: "day"` fetch is a Postgres
 * `date_trunc('day', created_at AT TIME ZONE 'UTC')::text` value — always `YYYY-MM-DD` at the
 * start regardless of what trails it (a bare date, a space-separated time,
 * or a `+00` offset depending on the driver/environment) — so a fixed
 * 10-character slice is a more robust normalization than routing through
 * `Date.parse`, whose handling of the non-`T`-separated Postgres text
 * format is not guaranteed consistent across JS engines. */
function toDayKey(groupKey: string): string {
  return groupKey.slice(0, 10);
}

/** Decision 5a: exact count of `status = 'error'` rows in the selected
 * range, no invented threshold. `rows` must already be trimmed to the
 * visible range — `LlmUsageScreen` passes `visibleResponse.summary`
 * directly (the server's own `[from, to)` WHERE clause already scopes it,
 * code-review finding: re-deriving the same rows via a client-side trim
 * would be redundant) — a day-grouped `UsageSummaryRowDto`'s own
 * `errorCount` field is the per-day error count, so the total is a plain
 * sum, no separate drill-down read needed at this work package (the
 * drill-down table itself, and its own per-row error badges, land in WP4). */
export function computeErrorCount(rows: readonly UsageSummaryRowDto[]): number {
  return rows.reduce((sum, row) => sum + row.errorCount, 0);
}

export interface SpikeFlag {
  /** `YYYY-MM-DD`. */
  day: string;
  isSpike: boolean;
}

/** Decision 5b's exact spike formula. `rows` is the FULL fetched set
 * (visible range + the extra 7 trailing days, Assumption A2) — every day in
 * `[visibleFrom, visibleTo)` is evaluated (using days before it that may
 * fall in the trailing-only window), but only days in that visible range
 * are returned; the trailing-only days themselves are never flagged or
 * rendered as their own row. */
export function computeSpikeFlags(rows: readonly UsageSummaryRowDto[], visibleFrom: string, visibleTo: string): SpikeFlag[] {
  const byDay = new Map<string, UsageSummaryRowDto>();
  for (const row of rows) {
    byDay.set(toDayKey(row.groupKey), row);
  }

  const visibleDays = enumerateDays(toDayKey(visibleFrom), toDayKey(visibleTo));

  // "≥7 calendar days of history since its first-ever recorded call"
  // (Decision 5b) — approximated, without a separate read, as the earliest
  // day present anywhere in the fetched window (visible range + the 7-day
  // trailing baseline fetch already reaches back that far). No rows at all
  // means no day is eligible.
  if (byDay.size === 0) {
    return visibleDays.map((day) => ({ day, isSpike: false }));
  }
  const firstUsageMs = Math.min(...[...byDay.keys()].map(dayKeyToUtcMs));

  return visibleDays.map((day) => {
    const dayMs = dayKeyToUtcMs(day);
    const daysSinceFirstUsage = (dayMs - firstUsageMs) / MS_PER_DAY;
    if (daysSinceFirstUsage < TRAILING_WINDOW_DAYS) {
      return { day, isSpike: false };
    }

    // No row at all (zero calls that day) counts as cost_usd = 0, NOT
    // excluded from the denominator (Decision 5b, verbatim).
    const trailingRows = Array.from({ length: TRAILING_WINDOW_DAYS }, (_, i) => {
      const offset = TRAILING_WINDOW_DAYS - i;
      return byDay.get(utcMsToDayKey(dayMs - offset * MS_PER_DAY));
    });
    // A trailing day with no row at all (zero calls) counts as $0 per the
    // comment above; a trailing day WITH a row but a null cost (unpriced
    // model) is unknown, not $0, and must be excluded from the baseline —
    // same reasoning as `targetCostKnown` below (code-review finding:
    // coercing an unpriced trailing day's null cost to 0 pulled the mean
    // down, so a genuinely normal-spend day on that unpriced baseline could
    // register as a false-positive spike).
    const knownTrailingCosts = trailingRows
      .map((row) => (row ? row.costUsd : 0))
      .filter((cost): cost is number => cost !== null);
    const trailingCallCounts = trailingRows.map((row) => (row ? row.callCount : 0));
    const anyTrailingCostPositive = knownTrailingCosts.some((cost) => cost > 0);

    const targetRow = byDay.get(day);
    // Distinct from "$0" — a row exists but has no priced cost (e.g. an
    // unpriced model), so it can't be compared against a cost baseline
    // (code-review finding: coercing this to 0 permanently masked a real
    // spike whenever the spike itself was against an unpriced model, since
    // 0 can never exceed a positive threshold).
    const targetCostKnown = targetRow !== undefined && targetRow.costUsd !== null;

    if (anyTrailingCostPositive && targetCostKnown && knownTrailingCosts.length > 0) {
      const meanCost = knownTrailingCosts.reduce((sum, cost) => sum + cost, 0) / knownTrailingCosts.length;
      const targetCost = targetRow!.costUsd as number;
      return { day, isSpike: targetCost > SPIKE_MULTIPLIER * meanCost };
    }

    // Either every trailing day's cost is zero/null, or the target day
    // itself has no priced cost to compare — fall back to call-count, same
    // 2x/7-day rule (Decision 5b).
    const meanCallCount = trailingCallCounts.reduce((sum, count) => sum + count, 0) / TRAILING_WINDOW_DAYS;
    const targetCallCount = targetRow ? targetRow.callCount : 0;
    return { day, isSpike: targetCallCount > SPIKE_MULTIPLIER * meanCallCount };
  });
}
