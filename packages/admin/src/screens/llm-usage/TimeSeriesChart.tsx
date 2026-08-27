// docs/specs/spec-llm-usage-dashboard.md Decision 6's first chart
// (docs/plans/plan-llm-usage-dashboard.md WP3) — the first Recharts chart
// in this codebase (spec's own "What's new here, with no existing
// precedent"). A combo line (cost, `--ds-color-series-1`) + bar (call
// volume, `--ds-color-series-2`) per day.
//
// Spike-flagged days (Decision 5b, computed by `needs-attention.ts`) render
// with a marker that is never color-only (UX & Design → Accessibility) —
// `SpikeDot` below adds a visible triangle glyph plus an SVG `<title>` text
// alternative alongside the color/stroke change.
//
// Per Decision 6/7, clicking a day is meant to filter the drill-down table
// — that table doesn't exist until WP4, so `onDayClick` is wired here (via
// Recharts' documented `onClick`/`activeLabel` container-click API, resolved
// via the shared `resolveClickedLabel` (`../../lib/resolve-clicked-label.js`
// — code-review finding: this file's own copy and CallSiteBreakdownChart.tsx's
// copy were deduped into one implementation) so the extraction logic itself
// is directly unit-testable without depending on Recharts' internal
// mouse-to-data coordinate mapping, which is not reliably reproducible in
// jsdom) but is optional and unused by `LlmUsageScreen` until then.
//
// Per UX & Design → Accessibility, a chart is a decorative overlay over
// data a table exposes accessibly — `aria-hidden` here anticipates WP4's
// paired drill-down table (this WP has no table yet to pair it with, but
// the chart itself carries no information that isn't also in the KPI
// stats/underlying rows already rendered elsewhere on the screen).
import { useMemo } from "react";

import { Bar, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import type { UsageSummaryRowDto } from "@knowhow/accounts/http-contract";

import { resolveClickedLabel } from "../../lib/resolve-clicked-label.js";
import type { SpikeFlag } from "./needs-attention.js";

export interface TimeSeriesPoint {
  /** `YYYY-MM-DD`. */
  day: string;
  costUsd: number;
  callCount: number;
  isSpike: boolean;
}

/** `UsageSummaryRowDto[]` (already trimmed to the visible range — the
 * server's own `[from, to)` WHERE clause, `LlmUsageScreen`'s own
 * `visibleResponse.summary`) + `computeSpikeFlags`'
 * per-day flags -> the series shape this chart renders. Driven off
 * `spikeFlags`' own day list (not `rows`) so every calendar day in the
 * visible range gets a point even when it has zero calls (no row at all —
 * `GetUsageSummary`'s plain `GROUP BY` never returns one), matching the
 * zero-call-day convention Decision 5b already establishes for the spike
 * baseline. */
export function shapeTimeSeriesData(rows: readonly UsageSummaryRowDto[], spikeFlags: readonly SpikeFlag[]): TimeSeriesPoint[] {
  const byDay = new Map(rows.map((row) => [row.groupKey.slice(0, 10), row]));
  return spikeFlags.map((flag) => {
    const row = byDay.get(flag.day);
    return {
      day: flag.day,
      costUsd: row ? (row.costUsd ?? 0) : 0,
      callCount: row ? row.callCount : 0,
      isSpike: flag.isSpike,
    };
  });
}

/** Extracts the clicked day. Re-exported so existing importers of this
 * chart module keep working — the actual implementation now lives in
 * `../../lib/resolve-clicked-label.js` (code-review finding: this file's
 * copy and CallSiteBreakdownChart.tsx's copy were deduped). */
export { resolveClickedLabel as resolveClickedDay } from "../../lib/resolve-clicked-label.js";

interface SpikeDotProps {
  cx?: number;
  cy?: number;
  payload?: TimeSeriesPoint;
}

/** Non-color-only spike marker (UX & Design → Accessibility): a distinct
 * stroke/shape AND a text alternative (`<title>` for assistive tech, plus a
 * visible glyph), never color alone. */
function SpikeDot({ cx, cy, payload }: SpikeDotProps) {
  if (cx === undefined || cy === undefined || !payload) {
    return null;
  }
  if (!payload.isSpike) {
    return <circle cx={cx} cy={cy} r={3} fill="var(--ds-color-series-1)" />;
  }
  return (
    <g data-testid={`spike-marker-${payload.day}`}>
      <title>{`Spike: ${payload.day}`}</title>
      <circle cx={cx} cy={cy} r={5} fill="var(--ds-color-series-1)" stroke="var(--ds-color-semantic-danger)" strokeWidth={2} />
      <text x={cx} y={cy - 8} textAnchor="middle" fontSize="var(--ds-typography-scale-xs-font-size)" fill="var(--ds-color-semantic-danger)" aria-hidden="true">
        ▲
      </text>
    </g>
  );
}

export interface TimeSeriesChartProps {
  /** Already trimmed to the visible range (the server's own `[from, to)`
   * WHERE clause) — this component never sees the extra trailing-baseline
   * days. */
  rows: readonly UsageSummaryRowDto[];
  /** One entry per visible day, ascending (`computeSpikeFlags`'s return
   * shape). */
  spikeFlags: readonly SpikeFlag[];
  /** Filters the drill-down table to the clicked day — unused until WP4
   * builds that table (see file header). */
  onDayClick?: (day: string) => void;
}

export function TimeSeriesChart({ rows, spikeFlags, onDayClick }: TimeSeriesChartProps) {
  const data = useMemo(() => shapeTimeSeriesData(rows, spikeFlags), [rows, spikeFlags]);

  return (
    <div aria-hidden="true" style={{ width: "100%", height: 300 }}>
      <ResponsiveContainer width="100%" height={300}>
        <ComposedChart
          data={data}
          onClick={(state) => {
            const day = resolveClickedLabel(state as { activeLabel?: unknown } | null);
            if (day !== undefined) {
              onDayClick?.(day);
            }
          }}
        >
          <CartesianGrid strokeDasharray="3 3" />
          <XAxis dataKey="day" />
          <YAxis yAxisId="cost" orientation="left" />
          <YAxis yAxisId="calls" orientation="right" />
          <Tooltip />
          <Bar yAxisId="calls" dataKey="callCount" name="Calls" fill="var(--ds-color-series-2)" />
          <Line yAxisId="cost" type="monotone" dataKey="costUsd" name="Cost (USD)" stroke="var(--ds-color-series-1)" dot={<SpikeDot />} activeDot={{ r: 6 }} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}
