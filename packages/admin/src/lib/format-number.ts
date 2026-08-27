// Shared thousands-separated integer formatting for admin screens. Pinned
// to "en-US" for the same determinism reason format-currency.ts/
// format-date.ts are (host/CI locale independence).
//
// Extracted (code-review finding) after LlmUsageScreen.tsx's own local
// `formatCount` (an `Intl.NumberFormat("en-US").format(value)` call) and
// UsageEntriesTable.tsx's three independent `.toLocaleString("en-US")`
// call sites drifted into two copies of the same formatting rule —
// format-currency.ts's own header comment names this exact pattern (a
// screen-local formatter reimplemented instead of reused) as the reason it
// was extracted for USD; this is the same fix for the sibling "count"
// formatter that wasn't folded in at the time.

const COUNT_FORMATTER = new Intl.NumberFormat("en-US");

export function formatCount(value: number): string {
  return COUNT_FORMATTER.format(value);
}
