// code/'s cursor encoding (spec-connectors.md "The four v1 connectors": delta
// mechanism = "git diff cursor..HEAD; cursor = commit SHA"; "Cursor
// opacity": the cursor is connector-defined and opaque to the runtime). Pure
// functions, no I/O — unit-tested directly.
//
// Like confluence/'s ConfluenceCursor (domain/cursor.ts there), the cursor
// this connector persists carries more than the bare commit SHA the spec
// table names at the conceptual level:
//
//   - `sinceSha` — the commit SHA a previously COMPLETED run finished at
//     (the property the spec table calls "cursor"). `null` means "no lower
//     bound" (first sync / full enumeration) — every connector must
//     tolerate a `null` request cursor (spec-connectors.md "Cursor
//     opacity").
//   - `targetSha` — the branch-head SHA this RUN resolved to, frozen across
//     every page of that run. `null` means "not yet resolved — this is
//     page 1 of a new run."
//   - `offset` — this connector's own client-side pagination position
//     within the current run's (deterministically sorted-by-path) file
//     list, reset to 0 once the run's terminal page is reached.
//
// `targetSha` is this connector's own addition beyond confluence's cursor
// shape, made necessary by a difference from Confluence's CQL: `git
// ls-tree`/`git diff` enumerate a SNAPSHOT at one commit, and this
// connector's own client-side offset pagination (see code-connector.ts) is
// only stable across pages if that commit stays fixed for the whole run —
// unlike Confluence's server-side offset pagination against a live,
// monotonically-time-ordered query, a moving branch head between two of
// this connector's own page fetches would silently reorder/reshape the
// file list out from under a plain integer offset. Freezing `targetSha` on
// the first page and threading it through every subsequent page's cursor
// is what keeps the run's pagination self-consistent even if the branch
// advances mid-run.
export interface CodeCursor {
  readonly sinceSha: string | null;
  readonly targetSha: string | null;
  readonly offset: number;
}

const INITIAL_CURSOR: CodeCursor = { sinceSha: null, targetSha: null, offset: 0 };

export function decodeCursor(cursor: string | null): CodeCursor {
  if (cursor === null) return INITIAL_CURSOR;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor);
  } catch {
    throw new Error(`code connector: unparseable cursor ${JSON.stringify(cursor)}`);
  }

  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "sinceSha" in parsed &&
    "targetSha" in parsed &&
    "offset" in parsed &&
    (typeof (parsed as { sinceSha: unknown }).sinceSha === "string" || (parsed as { sinceSha: unknown }).sinceSha === null) &&
    (typeof (parsed as { targetSha: unknown }).targetSha === "string" || (parsed as { targetSha: unknown }).targetSha === null) &&
    typeof (parsed as { offset: unknown }).offset === "number"
  ) {
    return parsed as CodeCursor;
  }

  throw new Error(`code connector: malformed cursor ${JSON.stringify(cursor)}`);
}

export function encodeCursor(cursor: CodeCursor): string {
  return JSON.stringify(cursor);
}
