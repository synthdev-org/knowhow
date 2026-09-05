// Shared date/time formatting for admin screens. Pinned to "en-US" rather
// than `undefined` (viewer locale) so rendered strings — and each screen's
// own tests — are deterministic regardless of the host/CI environment's
// default locale. A malformed/non-ISO input falls back to returning the raw
// string verbatim rather than rendering "Invalid Date".
//
// Extracted from three near-identical copies that had drifted into
// LicenseStatusPanel.tsx, ConflictsPanel.tsx, and ConnectorsPanel.tsx (each
// with its own NaN-guard + `toLocale*("en-US", ...)` pair) — a future
// locale/format tweak now only has one place to change.
//
// formatDate/formatDateTime also pin `timeZone: "UTC"`: every caller feeds
// them a server-issued absolute instant (disablesAt, lastUsedAt, createdAt,
// detectedAt, ...), and without an explicit timeZone, `toLocaleDateString`/
// `toLocaleString` render in the *host's* local timezone — for any viewer
// west of UTC, a timestamp at/near UTC midnight silently rendered as the
// previous calendar day. `formatTime` deliberately does NOT pin a timeZone:
// its only caller renders a timestamp generated client-side at click time
// (`new Date().toISOString()`), so it should keep showing the viewer's own
// local wall-clock time, not UTC.

function toValidDate(iso: string): Date | null {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "September 12, 2026" */
export function formatDate(iso: string): string {
  const date = toValidDate(iso);
  if (!date) {
    return iso;
  }
  return date.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

/** "Sep 12, 2026, 03:45 PM" */
export function formatDateTime(iso: string): string {
  const date = toValidDate(iso);
  if (!date) {
    return iso;
  }
  return date.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });
}

/** "15:45:00" — no date component, just enough to distinguish one request
 * from an earlier one on the same row within the same session. */
export function formatTime(iso: string): string {
  const date = toValidDate(iso);
  if (!date) {
    return iso;
  }
  return date.toLocaleTimeString("en-US", { hour12: false });
}
