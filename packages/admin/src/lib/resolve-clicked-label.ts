// Shared Recharts-click extraction (code-review finding — TimeSeriesChart.tsx's
// own `resolveClickedDay` and CallSiteBreakdownChart.tsx's own
// `resolveClickedCategory` independently implemented the identical logic; the
// second file's header comment argued against extracting until a genuine
// third consumer appeared, citing this repo's "second real consumer" norm —
// but that norm is itself set by `lazy-load`/`framing` (see root CLAUDE.md),
// which were both extracted at exactly two independently-drifted copies, not
// three, so the deferral's own stated precedent doesn't hold).
//
// Extracts the clicked category/day from Recharts' `onClick` container-event
// state (`{ activeLabel }`, the XAxis `dataKey` value nearest the click — the
// documented mechanism for "click anywhere in this category's column").
// Pulled out as a pure function so this adaptation is directly unit-testable
// without simulating a real mouse click through Recharts' internal
// coordinate math (not reliably reproducible in jsdom).
export function resolveClickedLabel(chartState: { activeLabel?: unknown } | null | undefined): string | undefined {
  if (chartState && typeof chartState.activeLabel === "string") {
    return chartState.activeLabel;
  }
  return undefined;
}
