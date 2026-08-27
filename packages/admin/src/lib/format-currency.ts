// Shared USD formatting for admin screens. Pinned to "en-US" rather than
// `undefined` (viewer locale) so rendered strings — and each screen's own
// tests — are deterministic regardless of the host/CI environment's default
// locale. `null` (no cost recorded) renders as an em dash rather than "$0.00",
// so "no data" is never confused with "zero cost."
//
// Extracted from two near-identical copies that had already drifted apart in
// naming (`formatUsd` in LlmUsageScreen.tsx, `formatCost` in
// UsageEntriesTable.tsx) despite being byte-for-byte the same
// `Intl.NumberFormat` call — the same drift `format-date.ts` was extracted to
// prevent for date formatting in this package (code-review finding).

const USD_FORMATTER = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

/** "$1,234.5678", or "—" when there is no cost data (`null`). */
export function formatUsd(value: number | null): string {
  if (value === null) {
    return "—";
  }
  return USD_FORMATTER.format(value);
}
