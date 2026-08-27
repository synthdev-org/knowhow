// Shared fixture table for isWithinRecurringWindow (Decision D1, 2026-08-09,
// docs/plans/plan-context-intelligence.md; Assumption A7) — ONE case list
// driving BOTH the pure-function unit test (index-query-filters.test.ts) and
// the pg-index-query.integration.test.ts JS/SQL parity suite, so an edit to
// either side's logic fails CI together (A7's own requirement: "generated
// from the pure function's own fixture table"). Deliberately includes
// year-boundary (wrap-around) spans and Feb-29 anchors — the two hazard
// classes A7 exists to make leap-day-safe and parity-safe by construction.

export interface RecurringWindowFixture {
  /** Stable, human-readable id — also doubles as the integration suite's
   * per-fixture embedding-seed key and chunk content, so a failing case is
   * identifiable from either suite's output without cross-referencing. */
  label: string;
  asOf: string;
  effectiveFrom: string;
  effectiveUntil: string;
  /** Expected `isWithinTemporalWindow`/SQL-twin result with `recurrence:
   * 'annual'`, `includeExpired: false`, `includePastExpired` unset. */
  expected: boolean;
}

export const RECURRING_WINDOW_FIXTURES: readonly RecurringWindowFixture[] = [
  {
    label: "mid-window-in",
    asOf: "2030-12-10T00:00:00Z",
    effectiveFrom: "2026-12-01T00:00:00Z",
    effectiveUntil: "2026-12-26T00:00:00Z",
    expected: true,
  },
  {
    label: "out-of-window",
    asOf: "2030-07-15T00:00:00Z",
    effectiveFrom: "2026-12-01T00:00:00Z",
    effectiveUntil: "2026-12-26T00:00:00Z",
    expected: false,
  },
  {
    label: "non-wrap-boundary-from",
    asOf: "2030-12-01T00:00:00Z",
    effectiveFrom: "2026-12-01T00:00:00Z",
    effectiveUntil: "2026-12-26T00:00:00Z",
    expected: true,
  },
  {
    label: "non-wrap-boundary-until",
    asOf: "2030-12-26T00:00:00Z",
    effectiveFrom: "2026-12-01T00:00:00Z",
    effectiveUntil: "2026-12-26T00:00:00Z",
    expected: true,
  },
  {
    label: "wrap-around-in-after-boundary",
    asOf: "2031-01-02T00:00:00Z",
    effectiveFrom: "2026-12-20T00:00:00Z",
    effectiveUntil: "2027-01-05T00:00:00Z",
    expected: true,
  },
  {
    label: "wrap-around-out",
    asOf: "2031-02-01T00:00:00Z",
    effectiveFrom: "2026-12-20T00:00:00Z",
    effectiveUntil: "2027-01-05T00:00:00Z",
    expected: false,
  },
  {
    label: "wrap-around-boundary-from",
    asOf: "2031-12-20T00:00:00Z",
    effectiveFrom: "2026-12-20T00:00:00Z",
    effectiveUntil: "2027-01-05T00:00:00Z",
    expected: true,
  },
  {
    label: "wrap-around-boundary-until",
    asOf: "2031-01-05T00:00:00Z",
    effectiveFrom: "2026-12-20T00:00:00Z",
    effectiveUntil: "2027-01-05T00:00:00Z",
    expected: true,
  },
  {
    // Anchor itself spans Feb 29 (a real leap-year date); asOf falls on
    // Feb 29 in a DIFFERENT leap year — the "two independent leap years"
    // case the ordinal comparison must handle with no year involved at all.
    label: "feb29-anchor-asof-leap-year-in",
    asOf: "2032-02-29T00:00:00Z",
    effectiveFrom: "2028-02-25T00:00:00Z",
    effectiveUntil: "2028-03-05T00:00:00Z",
    expected: true,
  },
  {
    // Same anchor; asOf is Mar 1 in a NON-leap year — ordinal 301 still
    // falls inside [225, 305] with no Feb-29 date ever constructed for the
    // non-leap as_of year (the make_date/Date-from-parts hazard A7 avoids).
    label: "feb29-anchor-asof-non-leap-year-in",
    asOf: "2031-03-01T00:00:00Z",
    effectiveFrom: "2028-02-25T00:00:00Z",
    effectiveUntil: "2028-03-05T00:00:00Z",
    expected: true,
  },
  {
    label: "feb29-anchor-asof-non-leap-year-out",
    asOf: "2031-02-20T00:00:00Z",
    effectiveFrom: "2028-02-25T00:00:00Z",
    effectiveUntil: "2028-03-05T00:00:00Z",
    expected: false,
  },
  {
    // A wrap-around span whose "until" side lands exactly on a leap day —
    // effectiveFrom/effectiveUntil span two CONSECUTIVE real calendar dates
    // (Dec 27 -> the following Feb 29, ~64 days, well under the CHECK's
    // <1-year anchor-span requirement) purely so the anchor itself is a
    // valid, insertable row; only the month-day ORDINALS (1227, 229) matter
    // to the wrap-around comparison, never the specific years.
    label: "wrap-around-until-is-feb29-in",
    asOf: "2031-01-15T00:00:00Z",
    effectiveFrom: "2027-12-27T00:00:00Z",
    effectiveUntil: "2028-02-29T00:00:00Z",
    expected: true,
  },
  {
    label: "wrap-around-until-is-feb29-out",
    asOf: "2031-03-15T00:00:00Z",
    effectiveFrom: "2027-12-27T00:00:00Z",
    effectiveUntil: "2028-02-29T00:00:00Z",
    expected: false,
  },
] as const;
