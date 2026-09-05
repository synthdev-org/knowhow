// assertedAt parsing/validation (pure domain logic; plan-phase-2.md
// "assertedAt parsing" testing requirement, spec-fact-context.md axis 2 -
// "asserted_at is required on every fact-context row"). A malformed/
// unparseable value must be detectable BEFORE any write - IndexDocument (a
// later, app-layer stage) calls this first and throws on failure, never
// partially writing.

import { InvalidAssertedAtError } from "./errors.js";

// Deliberately stricter than `new Date(x)` alone: the SPI's contract is an
// ISO 8601 string (IndexDocumentInput.assertedAt doc-comment: "ISO; source
// timestamp"), and `Date`'s constructor also accepts many non-ISO, ambiguous
// formats (e.g. "January 5, 2024", "5/1/2024") that would silently vary by
// JS engine/locale. Requiring the ISO date-time shape up front makes
// "unparseable" mean the same thing everywhere this runs.
//
// Split into a date-only prefix regex, a separate time-suffix regex, and a
// separate timezone-suffix regex (rather than one regex with both the time
// and timezone parts independently optional) so no single regex exceeds
// SonarQube's regex-complexity threshold (S5843) — `isIso8601` below
// recombines them with the exact same accept/reject behavior as the single
// combined pattern this replaced (timezone optionally following either the
// bare date or the time part).
const ISO_8601_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})/;
const ISO_8601_TIME_PATTERN = /^[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?/;
const ISO_8601_TZ_PATTERN = /^(Z|[+-]\d{2}:?\d{2})$/;

// `new Date(x)` silently rolls an out-of-range day-of-month into the next
// month (e.g. `new Date("2024-02-30")` succeeds as 2024-03-01) instead of
// rejecting it, so shape + Date parsing alone still lets a calendar-invalid
// but ISO-shaped timestamp (Feb 30, Apr 31, Feb 29 on a non-leap year - a
// realistic connector/source timestamp bug) through to the same Postgres
// TIMESTAMPTZ column that rejects it outright, aborting the whole
// document's transactional write (same bug class already fixed in
// enrichment's layer2-propositions.ts for LLM-extracted dates). Re-derive
// the date from its own y/m/d literal via Date.UTC and check it round-trips
// exactly.
function isValidCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isIso8601(value: string): boolean {
  const dateMatch = ISO_8601_DATE_PATTERN.exec(value);
  if (!dateMatch) {
    return false;
  }
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  if (!isValidCalendarDate(year, month, day)) {
    return false;
  }
  let rest = value.slice(dateMatch[0].length);
  if (rest === "") {
    return true;
  }
  const timeMatch = ISO_8601_TIME_PATTERN.exec(rest);
  if (timeMatch) {
    rest = rest.slice(timeMatch[0].length);
  }
  if (rest === "") {
    return true;
  }
  return ISO_8601_TZ_PATTERN.test(rest);
}

/**
 * Validates that `assertedAt` is a parseable ISO 8601 timestamp. Returns the
 * value unchanged (Postgres parses the TIMESTAMPTZ from the same string at
 * write time - this function's job is validation, not conversion).
 *
 * Throws `InvalidAssertedAtError` on anything that isn't a well-formed,
 * parseable ISO 8601 timestamp.
 */
export function parseAssertedAt(assertedAt: string): string {
  if (typeof assertedAt !== "string" || assertedAt.trim() === "") {
    throw new InvalidAssertedAtError(assertedAt);
  }
  if (!isIso8601(assertedAt)) {
    throw new InvalidAssertedAtError(assertedAt);
  }
  const parsed = new Date(assertedAt);
  if (Number.isNaN(parsed.getTime())) {
    throw new InvalidAssertedAtError(assertedAt);
  }
  return assertedAt;
}
