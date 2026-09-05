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
//   - `openThreads` — threads whose root fell out of `sinceTs`'s window while
//     this connector had last observed them still gaining replies (see
//     `slack-connector.ts`'s `fetch()`). `conversations.history`'s
//     `oldest=cursor` delta mechanism only ever re-surfaces a thread by its
//     ROOT message's `ts`, which never changes when a reply is added — so
//     without this, any thread whose root has already scrolled behind the
//     hi-water mark would never be re-drained by an incremental sync again,
//     only by the next whole-source `fetchAll` sweep (bug found in
//     production use: a thread accumulating replies well after its root
//     synced would silently stop updating in search results for up to
//     `sweep_interval`, not just `sync_interval`). Bounded, not unbounded
//     state: an entry is dropped the first time a recheck finds its reply
//     count unchanged (the thread has gone quiet) or its thread is no longer
//     reachable, so this set tracks only threads that are STILL actively
//     growing, never the connector's full thread history. Reset to `[]` by a
//     full sweep (`fetchAll`) — a full sweep already re-drains every live
//     thread root unconditionally, so it needs no separately-tracked state
//     and starting the next incremental cycle from a clean slate keeps this
//     from ever accumulating sweep-scale history.
export interface SlackOpenThread {
  readonly rootTs: string;
  readonly replyCount: number;
}

export interface SlackCursor {
  readonly sinceTs: string | null;
  readonly historyCursor: string | null;
  readonly openThreads: readonly SlackOpenThread[];
}

const INITIAL_CURSOR: SlackCursor = { sinceTs: null, historyCursor: null, openThreads: [] };

function isValidOpenThreads(value: unknown): value is readonly SlackOpenThread[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { rootTs: unknown }).rootTs === "string" &&
        typeof (entry as { replyCount: unknown }).replyCount === "number",
    )
  );
}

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
    // `openThreads` didn't exist before this field was added — a
    // previously-persisted cursor (or one missing/malformed on this field
    // alone) decodes to an empty tracked set rather than throwing, so
    // deploying this change never breaks an in-flight sync.
    const rawOpenThreads = (parsed as { openThreads?: unknown }).openThreads;
    const openThreads = isValidOpenThreads(rawOpenThreads) ? rawOpenThreads : [];
    return { sinceTs: (parsed as { sinceTs: string | null }).sinceTs, historyCursor: (parsed as { historyCursor: string | null }).historyCursor, openThreads };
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
