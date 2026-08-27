// Slack's cursor encoding (spec-connectors.md "The four v1 connectors": delta
// mechanism = "conversations.history oldest=cursor (last message ts)";
// plan-phase-3.md's slack column). Pure functions, no I/O — unit-tested
// directly. Mirrors confluence/'s cursor.ts split (a hi-water mark plus an
// in-run pagination position), for the same reason: the frozen SPI only
// requires `cursor: string`, treated as fully opaque by the runtime, so this
// two-field shape is this connector's own internal design choice.
//
//   - `sinceTs` — the hi-water Slack `ts` (seconds.microseconds string) of
//     the last message fully processed by a COMPLETED sync run. `null` means
//     "no lower bound" (first sync / full enumeration).
//   - `historyCursor` — Slack's own `response_metadata.next_cursor` pagination
//     token for `conversations.history`, valid only WITHIN the current run;
//     reset to `null` once that run's terminal page (`has_more: false`) is
//     reached, exactly as confluence's `start` resets to 0.
export interface SlackCursor {
  readonly sinceTs: string | null;
  readonly historyCursor: string | null;
}

const INITIAL_CURSOR: SlackCursor = { sinceTs: null, historyCursor: null };

export function decodeCursor(cursor: string | null): SlackCursor {
  if (cursor === null) return INITIAL_CURSOR;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor);
  } catch {
    throw new Error(`slack connector: unparseable cursor ${JSON.stringify(cursor)}`);
  }

  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "sinceTs" in parsed &&
    "historyCursor" in parsed &&
    (typeof (parsed as { sinceTs: unknown }).sinceTs === "string" || (parsed as { sinceTs: unknown }).sinceTs === null) &&
    (typeof (parsed as { historyCursor: unknown }).historyCursor === "string" ||
      (parsed as { historyCursor: unknown }).historyCursor === null)
  ) {
    return parsed as SlackCursor;
  }

  throw new Error(`slack connector: malformed cursor ${JSON.stringify(cursor)}`);
}

export function encodeCursor(cursor: SlackCursor): string {
  return JSON.stringify(cursor);
}

/** Slack `ts` values are `"<unix-seconds>.<microseconds>"` strings — compared
 *  numerically (never lexicographically: differing integer-part widths would
 *  otherwise sort wrong once a workspace's history crosses a 10-digit unix
 *  second boundary). Returns <0, 0, or >0 like a normal comparator. */
export function compareTs(a: string, b: string): number {
  return Number(a) - Number(b);
}

export function maxTs(a: string | null, b: string): string {
  if (a === null) return b;
  return compareTs(a, b) < 0 ? b : a;
}

export function tsToIso(ts: string): string {
  return new Date(Number(ts) * 1000).toISOString();
}
