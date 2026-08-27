// docs/specs/spec-llm-usage-dashboard.md Decision 6's third chart
// (docs/plans/plan-llm-usage-dashboard.md WP4). `GetUsageSummary`'s
// `groupBy` (`llm-usage/domain/usage-query.ts`'s `UsageSummaryOpts`) is a
// SINGLE dimension only — `"provider"` XOR `"model"`, never a combined
// `(provider, model)` pair — so a genuine cross-product "one bar per
// (provider, model) combination" isn't buildable from the existing
// `UsageQuery` port without a backend change outside this WP's stated
// client-side-only scope (this file adds no new client function; it reuses
// `getLlmUsageSummary`, already added in WP3, with two different `groupBy`
// values). This renders Decision 6's "provider/model breakdown ... grouped
// by provider then model" as two independently-clickable panels instead of
// one composite chart — "By provider" and "By model" — both built from
// `CallSiteBreakdownChart.tsx`'s shared `shapeBreakdownData`/
// `BreakdownBarChart`: same sort-by-cost-descending shape, same click-to-
// filter interaction, just two data sources instead of one. Each bar click
// sets exactly one of the table's `provider`/`model` filters (Decision 7),
// through the same `setFilters` call each `Select` control triggers
// manually.
import { useMemo } from "react";

import type { UsageSummaryRowDto } from "@knowhow/accounts/http-contract";

import { Stack, Text } from "@knowhow/ui";

import { BreakdownBarChart, shapeBreakdownData } from "./CallSiteBreakdownChart.js";

export interface ProviderModelBreakdownChartProps {
  /** Already scoped to the visible range via `GET /llm-usage/summary?groupBy=provider`. */
  providerRows: readonly UsageSummaryRowDto[];
  /** Already scoped to the visible range via `GET /llm-usage/summary?groupBy=model`. */
  modelRows: readonly UsageSummaryRowDto[];
  onProviderClick?: (provider: string) => void;
  onModelClick?: (model: string) => void;
}

interface BreakdownPanelProps {
  label: string;
  rows: readonly UsageSummaryRowDto[];
  barColor: string;
  onCategoryClick?: (category: string) => void;
}

// The "By provider"/"By model" panels below differ only in label/rows/
// color/click-handler — pulled into one component instead of two
// copy-pasted `<Stack>` blocks (code-review finding).
function BreakdownPanel({ label, rows, barColor, onCategoryClick }: BreakdownPanelProps) {
  const data = useMemo(() => shapeBreakdownData(rows), [rows]);
  return (
    <Stack gap="2xs">
      <Text size="xs" tone="muted">
        {label}
      </Text>
      <BreakdownBarChart data={data} barColor={barColor} onCategoryClick={onCategoryClick} />
    </Stack>
  );
}

export function ProviderModelBreakdownChart({ providerRows, modelRows, onProviderClick, onModelClick }: ProviderModelBreakdownChartProps) {
  return (
    <Stack gap="md">
      <BreakdownPanel label="By provider" rows={providerRows} barColor="var(--ds-color-series-3)" onCategoryClick={onProviderClick} />
      <BreakdownPanel label="By model" rows={modelRows} barColor="var(--ds-color-series-4)" onCategoryClick={onModelClick} />
    </Stack>
  );
}
