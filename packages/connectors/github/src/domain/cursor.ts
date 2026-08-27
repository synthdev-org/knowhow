// GitHub's cursor encoding (spec-connectors.md "The four v1 connectors":
// delta mechanism = "updated_since (hi-water ts)"; "Cursor opacity": the
// cursor is connector-defined and opaque to the runtime). Pure functions, no
// I/O — unit-tested directly. Mirrors confluence/src/domain/cursor.ts's
// split (a hi-water mark for the DELTA filter + a within-run pagination
// position), for the same reason: the frozen SPI only requires
// `cursor: string`, treated as fully opaque, but a single logical "run" can
// span more HTTP pages than fit in one `FetchResponse`.
//
//   - `since` — the hi-water ISO instant from the last COMPLETED run (the
//     property the connectors table names `updated_since`). `null` means
//     "no lower bound" (first sync / full enumeration).
//   - `page` — GitHub's own 1-indexed page-number pagination position WITHIN
//     the CURRENT run, reset to 1 once that run's terminal page is reached.
export interface GitHubCursor {
  readonly since: string | null;
  readonly page: number;
}

const INITIAL_CURSOR: GitHubCursor = { since: null, page: 1 };

export function decodeCursor(cursor: string | null): GitHubCursor {
  if (cursor === null) return INITIAL_CURSOR;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor);
  } catch {
    throw new Error(`github connector: unparseable cursor ${JSON.stringify(cursor)}`);
  }

  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "since" in parsed &&
    "page" in parsed &&
    (typeof (parsed as { since: unknown }).since === "string" || (parsed as { since: unknown }).since === null) &&
    typeof (parsed as { page: unknown }).page === "number"
  ) {
    return parsed as GitHubCursor;
  }

  throw new Error(`github connector: malformed cursor ${JSON.stringify(cursor)}`);
}

export function encodeCursor(cursor: GitHubCursor): string {
  return JSON.stringify(cursor);
}
