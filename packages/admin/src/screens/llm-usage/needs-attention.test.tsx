// Unit coverage for needs-attention.ts's own Decision 5 predicates —
// mirrors connector-health-rules.test.tsx's pure-function test shape.
import { describe, expect, it } from "vitest";

import type { UsageSummaryRowDto } from "@knowhow/accounts/http-contract";

import { computeErrorCount, computeSpikeFlags } from "./needs-attention";

function row(overrides: Partial<UsageSummaryRowDto> = {}): UsageSummaryRowDto {
  return {
    groupKey: "2026-08-01",
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 1,
    callCount: 10,
    errorCount: 0,
    ...overrides,
  };
}

describe("computeErrorCount", () => {
  it("sums errorCount across every row", () => {
    const rows = [row({ groupKey: "2026-08-01", errorCount: 2 }), row({ groupKey: "2026-08-02", errorCount: 3 })];
    expect(computeErrorCount(rows)).toBe(5);
  });

  it("is zero for an empty row set", () => {
    expect(computeErrorCount([])).toBe(0);
  });

  it("is zero when no row has any errors", () => {
    const rows = [row({ errorCount: 0 }), row({ groupKey: "2026-08-02", errorCount: 0 })];
    expect(computeErrorCount(rows)).toBe(0);
  });
});

/** Builds a contiguous run of `count` daily rows starting at `startDay`,
 * each with the given `costUsd`/`callCount` — the common fixture shape
 * every spike test below composes from. */
function dailyRows(startDay: string, count: number, costUsd: number, callCount: number): UsageSummaryRowDto[] {
  const startMs = Date.UTC(
    Number(startDay.slice(0, 4)),
    Number(startDay.slice(5, 7)) - 1,
    Number(startDay.slice(8, 10)),
  );
  return Array.from({ length: count }, (_, i) => {
    const dayMs = startMs + i * 24 * 60 * 60 * 1000;
    return row({ groupKey: new Date(dayMs).toISOString().slice(0, 10), costUsd, callCount });
  });
}

describe("computeSpikeFlags", () => {
  it("flags a day whose cost is >= 2x its trailing-7-day mean", () => {
    // 14 days of steady $1/day usage (7 trailing-baseline days + 7 visible
    // days), then the last visible day spikes to $10.
    const rows = dailyRows("2026-07-25", 13, 1, 10);
    rows.push(row({ groupKey: "2026-08-07", costUsd: 10, callCount: 10 }));

    const flags = computeSpikeFlags(rows, "2026-08-01", "2026-08-08");

    const spikeDay = flags.find((f) => f.day === "2026-08-07");
    expect(spikeDay?.isSpike).toBe(true);
    // Every other visible day (trailing mean also $1, own cost $1) is not a
    // spike.
    expect(flags.filter((f) => f.day !== "2026-08-07").every((f) => !f.isSpike)).toBe(true);
  });

  it("does not flag a day exactly at 2x the trailing mean (strictly greater than required)", () => {
    const rows = dailyRows("2026-07-25", 13, 1, 10);
    rows.push(row({ groupKey: "2026-08-07", costUsd: 2, callCount: 10 }));

    const flags = computeSpikeFlags(rows, "2026-08-01", "2026-08-08");

    expect(flags.find((f) => f.day === "2026-08-07")?.isSpike).toBe(false);
  });

  it("does not flag a day within a tenant's first 7 calendar days of any recorded usage", () => {
    // First-ever usage is 2026-08-01; the visible range starts the same
    // day, so every visible day is within the first 7 days of history and
    // must never be flagged, even one with a huge cost.
    const rows = [
      row({ groupKey: "2026-08-01", costUsd: 1, callCount: 10 }),
      row({ groupKey: "2026-08-02", costUsd: 1, callCount: 10 }),
      row({ groupKey: "2026-08-03", costUsd: 100, callCount: 10 }),
    ];

    const flags = computeSpikeFlags(rows, "2026-08-01", "2026-08-04");

    expect(flags.every((f) => !f.isSpike)).toBe(true);
  });

  it("counts a trailing-window day with zero calls as cost_usd = 0, not excluded from the denominator", () => {
    // Tenant has usage starting 2026-07-18 (>=7 days before the earliest
    // trailing day evaluated), but only 1 of the 7 trailing days before
    // 2026-08-08 (namely 2026-08-01) has any recorded cost ($14) — the
    // other 6 have no row at all. Mean = 14/7 = 2. A target cost of 5 is
    // >2x that mean.
    const rows = [
      row({ groupKey: "2026-07-18", costUsd: 1, callCount: 1 }),
      row({ groupKey: "2026-07-19", costUsd: 1, callCount: 1 }),
      row({ groupKey: "2026-07-20", costUsd: 1, callCount: 1 }),
      row({ groupKey: "2026-07-21", costUsd: 1, callCount: 1 }),
      row({ groupKey: "2026-07-22", costUsd: 1, callCount: 1 }),
      row({ groupKey: "2026-07-23", costUsd: 1, callCount: 1 }),
      row({ groupKey: "2026-07-24", costUsd: 1, callCount: 1 }),
      // 2026-07-25..2026-07-31: no rows at all (6 of the 7 trailing days).
      row({ groupKey: "2026-08-01", costUsd: 14, callCount: 5 }),
      row({ groupKey: "2026-08-08", costUsd: 5, callCount: 5 }),
    ];

    const flags = computeSpikeFlags(rows, "2026-08-08", "2026-08-09");

    // Trailing window for 2026-08-08 is 2026-08-01..2026-08-07: only
    // 2026-08-01 ($14) has a row, the other 6 count as $0 — mean = 2.
    // Target cost 5 > 2*2=4, so this must be flagged.
    expect(flags).toEqual([{ day: "2026-08-08", isSpike: true }]);
  });

  it("falls back to call-count when every trailing-window cost value is zero/null", () => {
    // 7 trailing days with no priced usage at all (cost_usd: null) but real
    // call volume, then the target day's call volume more than doubles.
    const trailing: UsageSummaryRowDto[] = [];
    const startMs = Date.UTC(2026, 6, 25); // 2026-07-25
    for (let i = 0; i < 7; i++) {
      const day = new Date(startMs + i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      trailing.push(row({ groupKey: day, costUsd: null, callCount: 4 }));
    }
    const rows = [...trailing, row({ groupKey: "2026-08-01", costUsd: null, callCount: 20 })];

    const flags = computeSpikeFlags(rows, "2026-08-01", "2026-08-02");

    // Trailing mean call count = 4; target call count 20 > 2*4=8.
    expect(flags).toEqual([{ day: "2026-08-01", isSpike: true }]);
  });

  it("does not fall back to call-count when at least one trailing day has a positive cost", () => {
    // 6 trailing days at $0/null, 1 trailing day with a small positive
    // cost — the cost-based check must be used (not the call-count
    // fallback), even though the call count alone would look like a spike.
    const trailing: UsageSummaryRowDto[] = [];
    const startMs = Date.UTC(2026, 6, 25); // 2026-07-25
    for (let i = 0; i < 7; i++) {
      const day = new Date(startMs + i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      trailing.push(row({ groupKey: day, costUsd: i === 0 ? 7 : 0, callCount: 1 }));
    }
    // Trailing mean cost = 7/7 = 1. Target cost 1 is not > 2*1=2, so this
    // must NOT be flagged even though target call count (100) dwarfs the
    // trailing call-count mean.
    const rows = [...trailing, row({ groupKey: "2026-08-01", costUsd: 1, callCount: 100 })];

    const flags = computeSpikeFlags(rows, "2026-08-01", "2026-08-02");

    expect(flags).toEqual([{ day: "2026-08-01", isSpike: false }]);
  });

  it("treats a target day with zero calls (no row at all) as zero cost/calls, never a spike", () => {
    // Steady $1/day usage for the trailing baseline, but the visible target
    // day itself (2026-08-07) has no row — a legitimate zero-call day, not
    // a data gap.
    const rows = dailyRows("2026-07-25", 13, 1, 10);

    const flags = computeSpikeFlags(rows, "2026-08-07", "2026-08-08");

    expect(flags).toEqual([{ day: "2026-08-07", isSpike: false }]);
  });

  it("treats a target day with zero calls as zero, even under the call-count fallback", () => {
    // 7 trailing days with call volume but no priced cost at all (fallback
    // to call-count), and the target day itself has no row.
    const trailing: UsageSummaryRowDto[] = [];
    const startMs = Date.UTC(2026, 6, 25); // 2026-07-25
    for (let i = 0; i < 7; i++) {
      const day = new Date(startMs + i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      trailing.push(row({ groupKey: day, costUsd: null, callCount: 4 }));
    }

    const flags = computeSpikeFlags(trailing, "2026-08-01", "2026-08-02");

    expect(flags).toEqual([{ day: "2026-08-01", isSpike: false }]);
  });

  it("returns no-spike flags for every visible day when no rows exist at all", () => {
    const flags = computeSpikeFlags([], "2026-08-01", "2026-08-04");
    expect(flags).toEqual([
      { day: "2026-08-01", isSpike: false },
      { day: "2026-08-02", isSpike: false },
      { day: "2026-08-03", isSpike: false },
    ]);
  });
});
