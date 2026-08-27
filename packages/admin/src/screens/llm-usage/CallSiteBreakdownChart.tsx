// docs/specs/spec-llm-usage-dashboard.md Decision 6's second chart
// (docs/plans/plan-llm-usage-dashboard.md WP4) — a horizontal bar, one bar
// per `CallSite` value present in the range, sorted descending by cost
// (Decision 6's own "sorted descending by cost"). Clicking a bar filters
// the drill-down table to that call site — wired by `LlmUsageScreen`
// through the SAME `setFilters` call the table's own call-site `Select`
// uses (Decision 7's "chart click == manual Select" requirement, not a
// separate code path).
//
// Reuses `TimeSeriesChart.tsx`'s container-`onClick` + `activeLabel`
// extraction approach via the shared `resolveClickedLabel`
// (`../../lib/resolve-clicked-label.js` — code-review finding: this file's
// own copy and `TimeSeriesChart.tsx`'s `resolveClickedDay` were deduped
// into one implementation, since this repo's actual "second real consumer"
// precedent — `lazy-load`/`framing`, root CLAUDE.md — extracts at exactly
// two independently-drifted copies, not three).
//
// `aria-hidden` on the outer wrapper, same as `TimeSeriesChart` — a
// decorative overlay over data the paired `UsageEntriesTable` already
// exposes accessibly (input/output tokens included), so this chart's own
// tooltip only needs to carry cost, not duplicate every column.
import { useMemo } from "react";

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import type { UsageSummaryRowDto } from "@knowhow/accounts/http-contract";

import { resolveClickedLabel } from "../../lib/resolve-clicked-label.js";

export interface BreakdownPoint {
  /** The `UsageSummaryRowDto.groupKey` value — a call site, provider, or
   * model name depending on which `groupBy` summary fetch this was shaped
   * from. */
  key: string;
  costUsd: number;
  tokens: number;
}

/** `UsageSummaryRowDto[]` (already scoped to one `groupBy` dimension) -> the
 * series shape every breakdown bar chart on this screen renders, sorted
 * descending by cost. Exported so `ProviderModelBreakdownChart.tsx` reuses
 * the exact same shaping for its own two panels rather than re-deriving
 * it. */
export function shapeBreakdownData(rows: readonly UsageSummaryRowDto[]): BreakdownPoint[] {
  return [...rows]
    .map((row) => ({ key: row.groupKey, costUsd: row.costUsd ?? 0, tokens: row.inputTokens + row.outputTokens }))
    .sort((a, b) => b.costUsd - a.costUsd);
}

/** Re-exported so existing importers of this chart module keep working —
 * the actual implementation now lives in `../../lib/resolve-clicked-label.js`
 * (see this file's header comment). */
export { resolveClickedLabel as resolveClickedCategory } from "../../lib/resolve-clicked-label.js";

export interface BreakdownBarChartProps {
  data: BreakdownPoint[];
  barColor: string;
  onCategoryClick?: (key: string) => void;
}

/** The shared rendering shell both `CallSiteBreakdownChart` (below) and
 * `ProviderModelBreakdownChart.tsx`'s two panels use — a horizontal bar
 * chart over an already-shaped `BreakdownPoint[]`. Exported for that same-
 * folder reuse (not a package boundary — both files live in this one
 * screen). */
export function BreakdownBarChart({ data, barColor, onCategoryClick }: BreakdownBarChartProps) {
  const height = Math.max(120, data.length * 36);
  return (
    <div aria-hidden="true" style={{ width: "100%", height }}>
      <ResponsiveContainer width="100%" height={height}>
        <BarChart
          data={data}
          layout="vertical"
          onClick={(state) => {
            const key = resolveClickedLabel(state as { activeLabel?: unknown } | null);
            if (key !== undefined) {
              onCategoryClick?.(key);
            }
          }}
        >
          <CartesianGrid strokeDasharray="3 3" />
          <XAxis type="number" />
          <YAxis type="category" dataKey="key" width={160} />
          <Tooltip />
          <Bar dataKey="costUsd" name="Cost (USD)" fill={barColor} cursor="pointer" />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export interface CallSiteBreakdownChartProps {
  /** Already scoped to the visible range via `GET /llm-usage/summary?groupBy=call_site`. */
  rows: readonly UsageSummaryRowDto[];
  /** Filters the drill-down table to the clicked call site — the same
   * `setFilters` call the table's own call-site `Select` triggers manually
   * (Decision 7). */
  onCallSiteClick?: (callSite: string) => void;
}

export function CallSiteBreakdownChart({ rows, onCallSiteClick }: CallSiteBreakdownChartProps) {
  const data = useMemo(() => shapeBreakdownData(rows), [rows]);
  return <BreakdownBarChart data={data} barColor="var(--ds-color-series-3)" onCategoryClick={onCallSiteClick} />;
}
